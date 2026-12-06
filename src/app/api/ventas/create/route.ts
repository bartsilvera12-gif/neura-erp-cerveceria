import { NextRequest, NextResponse } from "next/server";
import { getUserAndEmpresa } from "@/lib/middleware/auth";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import { createVentaTransaccionalPg, StockInsuficienteError } from "@/lib/ventas/server/create-venta-pg";
import { exigirSucursal, respuestaSucursalNoAsignada } from "@/lib/sucursales/filtro";
import type { CreateVentaItemInput } from "@/lib/ventas/server/create-venta-pg";
import { insertVentaPagoDetalle } from "@/lib/ventas/server/pago-detalle-pg";
import {
  errorDesglose,
  metodoEfectivoDeVenta,
  normalizarDesglose,
} from "@/lib/ventas/pago-mixto";
import { desgloseUsado } from "@/lib/ventas/types";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import type { Venta, LineaVenta } from "@/lib/ventas/types";
import { createServiceRoleClientWithDbSchema } from "@/lib/supabase/empresa-data-schema";
import { asMetadataObject, estaFacturado, marcarFacturado } from "@/lib/caja/facturacion";
import {
  leerCobrosParciales,
  leerDivision,
  leerItems,
  lineasDeParte,
  partesDeCuenta,
} from "@/lib/mesas/mesas-domain";
import { vincularMovimientosAVenta } from "@/lib/mesas/server/stock-mesa";
import { asignarLotesAVenta } from "@/lib/produccion/trazabilidad-lote";
import { resolverCajaParaVenta, CajaError } from "@/lib/caja/server/caja-pg";
import { firmaDeUsuario } from "@/lib/auth/nombre-para-registro";

/** Error tipado: el pedido que se intenta facturar ya tiene venta. */
class PedidoYaFacturadoError extends Error {
  constructor() {
    super("Este pedido ya fue facturado.");
    this.name = "PedidoYaFacturadoError";
  }
}

function asItems(body: unknown): CreateVentaItemInput[] | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { items?: unknown }).items;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: CreateVentaItemInput[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object") return null;
    const r = x as Record<string, unknown>;
    const tipoIva = r.tipo_iva;
    if (tipoIva !== "EXENTA" && tipoIva !== "5%" && tipoIva !== "10%") return null;
    const tp = r.tipo_precio;
    const tipoPrecio: "minorista" | "mayorista" | "distribuidor" | "costo" =
      tp === "mayorista" || tp === "distribuidor" || tp === "costo" ? tp : "minorista";
    out.push({
      producto_id: String(r.producto_id ?? ""),
      producto_nombre: String(r.producto_nombre ?? ""),
      sku: String(r.sku ?? ""),
      cantidad: Number(r.cantidad),
      precio_venta_original: Number(r.precio_venta_original),
      precio_venta: Number(r.precio_venta),
      tipo_iva: tipoIva,
      tipo_precio: tipoPrecio,
      subtotal: Number(r.subtotal),
      monto_iva: Number(r.monto_iva),
      total_linea: Number(r.total_linea),
    });
  }
  // NaN/Infinity bypasean el chequeo de coherencia de totales en
  // create-venta-pg.ts (Math.abs(NaN - x) > TOL es siempre false en JS), así
  // que se rechazan acá antes de llegar a esa validación.
  if (
    out.some(
      (i) =>
        !i.producto_id ||
        !(i.cantidad > 0) ||
        !Number.isFinite(i.precio_venta_original) ||
        !Number.isFinite(i.precio_venta) ||
        i.precio_venta < 0 ||
        !Number.isFinite(i.subtotal) ||
        !Number.isFinite(i.monto_iva) ||
        !Number.isFinite(i.total_linea)
    )
  ) {
    return null;
  }
  return out;
}

function toVentaResponse(
  items: CreateVentaItemInput[],
  meta: {
    id: string;
    numero_control: string;
    fechaIso: string;
    moneda: Venta["moneda"];
    tipo_cambio: number;
    tipo_venta: Venta["tipo_venta"];
    plazo_dias?: number;
    metodo_pago?: Venta["metodo_pago"];
    pagos_desglose?: Venta["pagos_desglose"];
    subtotal: number;
    monto_iva: number;
    total: number;
    genera_nota_remision?: boolean;
    nota_remision_numero?: string | null;
  }
): Venta {
  const lineas: LineaVenta[] = items.map((i) => ({
    producto_id: i.producto_id,
    producto_nombre: i.producto_nombre,
    sku: i.sku,
    cantidad: i.cantidad,
    precio_venta_original: i.precio_venta_original,
    precio_venta: i.precio_venta,
    tipo_iva: i.tipo_iva,
    tipo_precio: i.tipo_precio,
    subtotal: i.subtotal,
    monto_iva: i.monto_iva,
    total_linea: i.total_linea,
  }));
  return {
    id: meta.id,
    numero_control: meta.numero_control,
    items: lineas,
    moneda: meta.moneda,
    tipo_cambio: meta.tipo_cambio,
    subtotal: meta.subtotal,
    monto_iva: meta.monto_iva,
    total: meta.total,
    tipo_venta: meta.tipo_venta,
    plazo_dias: meta.plazo_dias,
    metodo_pago: meta.metodo_pago,
    pagos_desglose: meta.pagos_desglose ?? null,
    genera_nota_remision: meta.genera_nota_remision === true,
    nota_remision_numero: meta.nota_remision_numero ?? null,
    fecha: meta.fechaIso,
  };
}

/**
 * POST /api/ventas/create — venta + ítems + stock + movimientos (una transacción Postgres).
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getUserAndEmpresa(request);
    if (!auth) {
      return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(errorResponse("JSON inválido."), { status: 400 });
    }

    const items = asItems(body);
    if (!items) {
      return NextResponse.json(errorResponse("Payload inválido: items requeridos."), { status: 400 });
    }

    const o = body as Record<string, unknown>;
    const moneda = o.moneda === "USD" ? "USD" : "GS";
    const tipoCambio = Number(o.tipo_cambio) || 1;
    const tipoVenta = o.tipo_venta === "CREDITO" ? "CREDITO" : "CONTADO";
    const plazoDias =
      tipoVenta === "CREDITO" && o.plazo_dias != null && String(o.plazo_dias).trim() !== ""
        ? parseInt(String(o.plazo_dias), 10)
        : null;
    /**
     * Método de cobro y, si es mixto, el reparto.
     *
     * La validación se repite acá aunque la pantalla ya la haga: una llamada
     * directa a la API podía grabar `mixto` con un reparto que no suma el
     * total, y eso descuadra el arqueo de caja sin que nada avise. El total
     * contra el que se valida es el declarado, que unas líneas más abajo se
     * verifica contra la suma de los ítems.
     */
    const desgloseRaw = normalizarDesglose(o.pagos_desglose);
    const { metodo: metodoPago, desglose: pagosDesglose } = metodoEfectivoDeVenta(
      typeof o.metodo_pago === "string" ? o.metodo_pago : "efectivo",
      desgloseRaw
    );
    if (metodoPago === "mixto") {
      const eDesglose = errorDesglose(pagosDesglose, Number(o.total) || 0);
      if (eDesglose) {
        return NextResponse.json(errorResponse(eDesglose), { status: 400 });
      }
    }
    const clienteRaw = o.cliente_id;
    const clienteId =
      clienteRaw === null || clienteRaw === undefined || clienteRaw === ""
        ? null
        : String(clienteRaw);
    const observaciones =
      o.observaciones === null || o.observaciones === undefined
        ? null
        : String(o.observaciones).slice(0, 4000);
    const permitirSinStock = o.permitir_sin_stock === true;
    const emitirFacturaFlag = o.emitir_factura !== false;

    // Defensa en profundidad: estas dos reglas hoy solo viven en el frontend
    // (ventas/nueva/page.tsx). Una llamada directa a la API podía saltarlas:
    //  - CREDITO sin cliente: la venta se creaba igual con tipo_venta='CREDITO'
    //    pero createVentaTransaccionalPg solo abre CxC si hay clienteId — quedaba
    //    "fiado" sin ningún mecanismo de cobranza asociado.
    //  - emitir_factura=true sin cliente: SIFEN exige receptor; se descontaba
    //    stock y creaba la venta antes de que el puente venta→factura fallara
    //    (o peor, generara una FAC-XXXXXX sin razón social/RUC).
    if (tipoVenta === "CREDITO" && !clienteId) {
      return NextResponse.json(
        errorResponse("Una venta a crédito requiere un cliente seleccionado."),
        { status: 400 }
      );
    }
    if (emitirFacturaFlag && !clienteId) {
      return NextResponse.json(
        errorResponse("Para emitir factura electrónica se requiere un cliente seleccionado."),
        { status: 400 }
      );
    }
    // Pedido (proyecto) que se está facturando desde Caja. Opcional.
    const pedidoId = typeof o.pedido_id === "string" && o.pedido_id.trim() ? o.pedido_id.trim() : null;

    // Pedido de cocina (modalidad obligatoria en instancia En lo de Mari)
    const pedidoRaw = (o.pedido_cocina ?? null) as Record<string, unknown> | null;
    type PedidoCocinaParsed = {
      modalidad: "local" | "delivery" | "carry_out";
      mesa: string | null;
      cliente_nombre: string | null;
      cliente_telefono: string | null;
      direccion_entrega: string | null;
      observacion: string | null;
    };
    let pedidoCocina: PedidoCocinaParsed | null = null;
    if (pedidoRaw && typeof pedidoRaw === "object") {
      const m = pedidoRaw.modalidad;
      if (m !== "local" && m !== "delivery" && m !== "carry_out") {
        return NextResponse.json(
          errorResponse("Modalidad de pedido inválida (local | delivery | carry_out)."),
          { status: 400 }
        );
      }
      const trim = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      const mesa = trim(pedidoRaw.mesa);
      const cliNombre = trim(pedidoRaw.cliente_nombre);
      const cliTel = trim(pedidoRaw.cliente_telefono);
      const direccion = trim(pedidoRaw.direccion_entrega);
      const obs = trim(pedidoRaw.observacion);
      if (m === "delivery" && (cliTel.length === 0 || direccion.length === 0)) {
        return NextResponse.json(
          errorResponse("Teléfono y dirección requeridos para Delivery."),
          { status: 400 }
        );
      }
      pedidoCocina = {
        modalidad: m,
        mesa: mesa || null,
        cliente_nombre: cliNombre || null,
        cliente_telefono: cliTel || null,
        direccion_entrega: direccion || null,
        observacion: obs || null,
      };
    }

    const subtotalDeclarado = Number(o.subtotal);
    const montoIvaDeclarado = Number(o.monto_iva);
    const totalDeclarado = Number(o.total);

    if ([subtotalDeclarado, montoIvaDeclarado, totalDeclarado].some((n) => !Number.isFinite(n))) {
      return NextResponse.json(errorResponse("Totales inválidos."), { status: 400 });
    }

    if (moneda === "USD" && tipoCambio <= 0) {
      return NextResponse.json(errorResponse("Tipo de cambio inválido para USD."), { status: 400 });
    }

    const schema = await fetchDataSchemaForEmpresaId(auth.empresa_id);

    // Anti doble facturación: si se factura un pedido, verificar que aún no tenga venta.
    // (Se valida ANTES de crear la venta para no descontar stock por un pedido ya facturado.)
    const sbPedido = pedidoId ? createServiceRoleClientWithDbSchema(schema) : null;
    let stockYaDescontado = false;
    // Cobro por partes de una mesa (un comensal o una parte igual).
    const parteClave =
      pedidoId && typeof o.pedido_parte === "string" && o.pedido_parte.trim() !== "" ? o.pedido_parte : null;
    if (pedidoId && sbPedido) {
      const pq = await sbPedido
        .from("proyectos")
        .select("id, metadata, brief_data")
        .eq("empresa_id", auth.empresa_id)
        .eq("id", pedidoId)
        .maybeSingle();
      if (pq.error) throw new Error(pq.error.message);
      if (!pq.data) {
        return NextResponse.json(errorResponse("El pedido a facturar no existe."), { status: 404 });
      }
      if (estaFacturado((pq.data as { metadata?: unknown }).metadata)) {
        throw new PedidoYaFacturadoError();
      }
      // Mesa abierta: cada ronda ya descontó el stock al servirse, así que esta
      // venta cobra y factura pero NO vuelve a tocarlo. Sin esto, la mesa
      // descontaría dos veces lo mismo.
      const metaPedido = (pq.data as { metadata?: unknown }).metadata;
      if (parteClave) {
        const metaObj = asMetadataObject(metaPedido);
        const itemsMesa = leerItems(asMetadataObject((pq.data as { brief_data?: unknown }).brief_data).items);
        if (!lineasDeParte(itemsMesa, parteClave)) {
          return NextResponse.json(errorResponse("Esa parte no existe en la cuenta de la mesa."), { status: 400 });
        }
        const cobros = leerCobrosParciales(metaObj);
        if (cobros.some((c) => c.clave === parteClave)) {
          return NextResponse.json(
            errorResponse(`Esa parte ya se cobró (venta ${cobros.find((c) => c.clave === parteClave)?.venta_numero}).`),
            { status: 409 }
          );
        }
        const modoParte = parteClave.startsWith("i:") ? "iguales" : "comensales";
        const division = leerDivision(metaObj);
        if (division && division.modo !== modoParte) {
          return NextResponse.json(
            errorResponse("La mesa se está cobrando de otra forma (por comensal o en partes iguales)."),
            { status: 409 }
          );
        }
        if (modoParte === "iguales" && division?.partes && parteClave.split("/")[1] !== String(division.partes)) {
          return NextResponse.json(errorResponse("La cantidad de partes no coincide con la división de la mesa."), { status: 409 });
        }
      }
      stockYaDescontado =
        metaPedido != null &&
        typeof metaPedido === "object" &&
        (metaPedido as Record<string, unknown>).stock_descontado_en_mesa === true;
    }

    // Caja del turno: resuelve a qué caja abierta se imputa la venta (0→null,
    // 1→esa, varias→exige elegir). No bloquea la venta si no hay caja abierta.
    const sucursalIdVenta = exigirSucursal(auth);
    let cajaIdVenta: string | null = null;
    try {
      const cajaPedida = o.caja_id != null && String(o.caja_id).trim() !== "" ? String(o.caja_id).trim() : null;
      // Una venta a crédito no mueve efectivo: no necesita caja abierta.
      cajaIdVenta = await resolverCajaParaVenta(schema, auth.empresa_id, sucursalIdVenta, cajaPedida, {
        exigirAbierta: tipoVenta !== "CREDITO",
      });
    } catch (e) {
      if (e instanceof CajaError) return NextResponse.json(errorResponse(e.message), { status: e.status });
      throw e;
    }

    const { ventaId, numeroControl, fechaIso, notaRemisionNumero, facturaId, numeroFactura, facturaWarning } = await createVentaTransaccionalPg({
      schema,
      empresaId: auth.empresa_id,
      sucursalId: sucursalIdVenta,
      clienteId,
      observaciones,
      moneda,
      tipoCambio,
      tipoVenta,
      plazoDias: Number.isFinite(plazoDias as number) ? plazoDias : null,
      metodoPago,
      pagosDesglose,
      items,
      subtotalDeclarado,
      montoIvaDeclarado,
      totalDeclarado,
      pedidoCocina,
      permitirSinStock,
      omitirStock: stockYaDescontado,
      generaNotaRemision: o.genera_nota_remision === true,
      // Default true (compat) — solo se salta el puente venta→factura si el
      // cajero explícitamente eligió "solo ticket" al confirmar la venta.
      emitirFactura: emitirFacturaFlag,
      createdBy: auth.usuarioCatalogId ?? null,
      usuarioNombre: firmaDeUsuario(auth),
      cajaId: cajaIdVenta,
    });

    /**
     * De qué lote salió lo vendido. Se asigna por orden de envasado, después de
     * que la venta exista: el cajero no elige nada.
     *
     * Best-effort a propósito: si falla, la venta ya está hecha y no se toca.
     * Perder la trazabilidad es malo; perder la venta, peor.
     */
    try {
      const sbLotes = createServiceRoleClientWithDbSchema(schema);
      await asignarLotesAVenta(sbLotes, {
        empresaId: auth.empresa_id,
        ventaId,
        items: items.map((i) => ({ producto_id: i.producto_id, cantidad: Number(i.cantidad) || 0 })),
      });
    } catch (e) {
      console.error(
        "[ventas/create] no se pudo asignar el lote de produccion:",
        e instanceof Error ? e.message : e
      );
    }

    // Vincular el pedido facturado con la venta creada (Caja). Trazabilidad:
    // presupuesto → pedido → venta. Marca el pedido como 'facturado' con venta_id.
    // Best-effort: la venta ya existe; si esto falla, la venta NO se revierte (se loguea).
    if (pedidoId && sbPedido) {
      try {
        const pq = await sbPedido
          .from("proyectos")
          .select("metadata")
          .eq("empresa_id", auth.empresa_id)
          .eq("id", pedidoId)
          .maybeSingle();
        const metaActual = (pq.data as { metadata?: unknown } | null)?.metadata;
        let nuevaMeta: Record<string, unknown> = marcarFacturado(metaActual, fechaIso, ventaId, numeroControl);
        let mesaCompleta = true;
        if (parteClave) {
          // Cobro parcial: se registra la parte y la mesa sigue en Caja hasta
          // que estén pagas todas.
          const pb = await sbPedido
            .from("proyectos")
            .select("brief_data")
            .eq("empresa_id", auth.empresa_id)
            .eq("id", pedidoId)
            .maybeSingle();
          const itemsMesa = leerItems(asMetadataObject((pb.data as { brief_data?: unknown } | null)?.brief_data).items);
          const metaObj = asMetadataObject(metaActual);
          const modo = parteClave.startsWith("i:") ? "iguales" : "comensales";
          const nPartes = modo === "iguales" ? Number(parteClave.split("/")[1]) : undefined;
          const cobros = [
            ...leerCobrosParciales(metaObj),
            { clave: parteClave, venta_id: ventaId, venta_numero: numeroControl, total: totalDeclarado, at: fechaIso },
          ];
          const todas = partesDeCuenta(itemsMesa, modo, nPartes);
          mesaCompleta = todas.every((p) => cobros.some((c) => c.clave === p.clave));
          const base = mesaCompleta ? nuevaMeta : metaObj;
          nuevaMeta = {
            ...base,
            division: modo === "iguales" ? { modo, partes: nPartes } : { modo },
            cobros_parciales: cobros,
          };
        }
        const upd = await sbPedido
          .from("proyectos")
          .update({ metadata: nuevaMeta, last_activity_at: fechaIso, ultimo_movimiento_at: fechaIso })
          .eq("empresa_id", auth.empresa_id)
          .eq("id", pedidoId);
        if (upd.error) {
          console.error("[ventas/create] no se pudo marcar pedido facturado:", upd.error.message);
        }
        // Las salidas de stock que dejó cada ronda no tenían venta todavía.
        // Engancharlas acá evita que el kardex quede con salidas huérfanas.
        if (stockYaDescontado && mesaCompleta) {
          try {
            await vincularMovimientosAVenta(sbPedido, {
              empresaId: auth.empresa_id,
              mesaId: pedidoId,
              ventaId,
            });
          } catch (e) {
            console.error(
              "[ventas/create] no se pudieron vincular los movimientos de la mesa:",
              e instanceof Error ? e.message : e
            );
          }
        }
      } catch (e) {
        console.error("[ventas/create] link pedido->venta fallo (venta OK):", e instanceof Error ? e.message : e);
      }
    }

    /**
     * Detalle de cobro (conciliación bancaria) — best-effort, FUERA de la
     * transacción de venta. Si falla, la venta queda igual.
     *
     * Que sea best-effort es seguro para la conciliación, que tolera huecos,
     * pero NO lo sería para la caja: por eso el reparto del cobro mixto ya se
     * guardó en la propia venta (`pagos_desglose`) y el arqueo lo lee de ahí,
     * no de acá.
     *
     * Un cobro mixto deja una fila por método; el resto, una sola por el total.
     * Los datos bancarios (entidad, referencia, titular) acompañan al método
     * que no es efectivo: es el único que los necesita.
     */
    try {
      const pd = (o.pago_detalle ?? null) as Record<string, unknown> | null;
      const str = (v: unknown, max = 200) =>
        v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim().slice(0, max);
      const fechaAcred = (() => {
        const v = pd?.fecha_acreditacion;
        return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
      })();
      const entidadId = pd?.entidad_bancaria_id ? String(pd.entidad_bancaria_id) : null;
      const entidadNombre = str(pd?.entidad_nombre_snapshot);
      const referencia = str(pd?.referencia);
      const titular = str(pd?.titular);
      const observacion = str(pd?.observacion, 500);

      const filas =
        metodoPago === "mixto" && pagosDesglose
          ? desgloseUsado(pagosDesglose).map(({ metodo, monto }) => ({ metodo, monto }))
          : [{ metodo: metodoPago as "efectivo" | "transferencia" | "tarjeta", monto: totalDeclarado }];

      for (const f of filas) {
        const esEfectivo = f.metodo === "efectivo";
        await insertVentaPagoDetalle(schema, auth.empresa_id, ventaId, {
          metodo_pago: f.metodo,
          entidad_bancaria_id: esEfectivo ? null : entidadId,
          entidad_nombre_snapshot: esEfectivo ? null : entidadNombre,
          monto: f.monto,
          referencia: esEfectivo ? null : referencia,
          titular: esEfectivo ? null : titular,
          fecha_acreditacion: esEfectivo ? null : fechaAcred,
          observacion,
        });
      }
    } catch (e) {
      console.error("[ventas/create] pago_detalle best-effort fallo (venta OK):", e instanceof Error ? e.message : e);
    }

    let sub = 0;
    let iv = 0;
    let tot = 0;
    for (const it of items) {
      sub += it.subtotal;
      iv += it.monto_iva;
      tot += it.total_linea;
    }

    const venta = toVentaResponse(items, {
      id: ventaId,
      numero_control: numeroControl,
      fechaIso,
      moneda,
      tipo_cambio: tipoCambio,
      tipo_venta: tipoVenta,
      plazo_dias: tipoVenta === "CREDITO" ? plazoDias ?? undefined : undefined,
      metodo_pago: metodoPago,
      pagos_desglose: pagosDesglose,
      subtotal: sub,
      monto_iva: iv,
      total: tot,
      genera_nota_remision: !!notaRemisionNumero,
      nota_remision_numero: notaRemisionNumero,
    });

    return NextResponse.json(successResponse({
      venta,
      nota_remision_numero: notaRemisionNumero,
      // Puente Venta → Factura ERP (SIFEN). El front usa `factura.id` para
      // redirigir al detalle /facturas/[id] donde vive el panel SIFEN.
      factura: facturaId ? { id: facturaId, numero_factura: numeroFactura } : null,
      factura_warning: facturaWarning ?? null,
    }));
  } catch (err) {
    // Falta de stock sin autorizar: 409 con el detalle de faltantes para que la UI
    // muestre el modal de confirmación y reintente con permitir_sin_stock=true.
    if (err instanceof StockInsuficienteError) {
      return NextResponse.json(
        { ...errorResponse("Stock insuficiente: requiere confirmación."), faltantes: err.faltantes },
        { status: 409 }
      );
    }
    if (err instanceof PedidoYaFacturadoError) {
      return NextResponse.json(errorResponse(err.message), { status: 409 });
    }
    const msg = err instanceof Error ? err.message : "Error al crear la venta.";
    const status =
      msg.includes("Stock insuficiente") ||
      msg.includes("no existen") ||
      msg.includes("Cliente no encontrado") ||
      msg.includes("Totales no coinciden") ||
      msg.includes("al menos un")
        ? 400
        : 500;
    return NextResponse.json(errorResponse(msg), { status });
  }
}
