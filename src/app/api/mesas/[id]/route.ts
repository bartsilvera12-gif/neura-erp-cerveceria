import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { exigirSucursal, respuestaSucursalNoAsignada } from "@/lib/sucursales/filtro";
import { guardarItems, leerMesa } from "@/lib/mesas/server/mesas-pg";
import { asignarComensales, leerCobrosParciales, normalizarComensales, quitarItem } from "@/lib/mesas/mesas-domain";
import { devolverItem } from "@/lib/mesas/server/stock-mesa";
import { marcarCanceladoDesdeCaja, marcarEnviadoACaja } from "@/lib/caja/facturacion";
import { isoLocalPy } from "@/lib/fecha/paraguay";
import { firmaDeUsuario } from "@/lib/auth/nombre-para-registro";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/mesas/[id] — la cuenta de una mesa. */
export async function GET(request: NextRequest, { params }: Ctx) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const { id } = await params;
    const r = await leerMesa(ctx.supabase, ctx.auth.empresa_id, exigirSucursal(ctx.auth), id);
    if (!r) return NextResponse.json(errorResponse("Esa mesa no existe."), { status: 404 });
    return NextResponse.json(
      successResponse({ mesa: { ...r.mesa, cobros_parciales: leerCobrosParciales(r.metadata), comensales_mesa: normalizarComensales(r.brief.comensales) } })
    );
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/mesas/[id] GET]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo cargar la mesa."), { status: 500 });
  }
}

/**
 * POST /api/mesas/[id] — acciones sobre la cuenta. Body: { accion, … }
 *
 *   · `cerrar`      → la manda a Caja. No cobra: Caja cobra, descuenta stock y
 *                     marca el pedido facturado, que es el circuito que ya
 *                     existía para los pedidos.
 *   · `reabrir`     → la saca de Caja y la devuelve al salón, para cuando la
 *                     mesa pide una vuelta más después de pedir la cuenta.
 *   · `quitar_item` → saca una línea de la última ronda (ver `mesas-domain`).
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const { supabase: sb, auth } = ctx;
    const sucursalId = exigirSucursal(auth);
    const { id } = await params;

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const accion = String(body?.accion ?? "").trim();

    const r = await leerMesa(sb, auth.empresa_id, sucursalId, id);
    if (!r) return NextResponse.json(errorResponse("Esa mesa no existe."), { status: 404 });
    if (r.mesa.facturacion_estado === "facturado") {
      return NextResponse.json(errorResponse("Esa mesa ya fue cobrada."), { status: 409 });
    }

    if (accion === "cerrar") {
      if (r.mesa.items.length === 0) {
        return NextResponse.json(
          errorResponse("La mesa no tiene nada cargado: no hay qué cobrar."),
          { status: 400 }
        );
      }
      if (r.mesa.facturacion_estado === "pendiente_caja") {
        // No es un error: la mesa ya está esperando en Caja y el cajero puede
        // cobrarla igual. Devolver 409 haría pensar que algo se rompió.
        return NextResponse.json(successResponse({ id, ya_estaba: true }));
      }
      const ahora = isoLocalPy(new Date());
      const upd = await sb
        .from("proyectos")
        .update({
          metadata: { ...marcarEnviadoACaja(r.metadata, ahora), mesa_cerrada_at: ahora },
          last_activity_at: ahora,
          ultimo_movimiento_at: ahora,
        })
        .eq("empresa_id", auth.empresa_id)
        .eq("id", id);
      if (upd.error) return NextResponse.json(errorResponse(upd.error.message), { status: 400 });
      return NextResponse.json(successResponse({ id, ya_estaba: false }));
    }

    const cobrosParciales = leerCobrosParciales(r.metadata);

    if (accion === "asignar_comensales") {
      // Se puede hacer al cargar la ronda o después, incluso con la cuenta en
      // Caja, mientras no se haya cobrado ninguna parte.
      if (cobrosParciales.length > 0) {
        return NextResponse.json(
          errorResponse("Ya se cobró una parte de la mesa: no se pueden reasignar los ítems."),
          { status: 409 }
        );
      }
      const res = asignarComensales(r.mesa.items, Number(body?.indice), body?.comensales, typeof body?.linea_id === "string" ? body.linea_id : undefined);
      if (!res.ok) return NextResponse.json(errorResponse(res.error), { status: 400 });
      await guardarItems(sb, auth.empresa_id, id, r.brief, res.items);
      return NextResponse.json(successResponse({ items: res.items }));
    }

    if (accion === "agregar_comensal") {
      // Guarda el nombre en la mesa aunque todavía no tenga consumos, para que
      // no se pierda al actualizar la página.
      if (r.mesa.facturacion_estado === "pendiente_caja") {
        return NextResponse.json(errorResponse("La mesa ya está en Caja."), { status: 409 });
      }
      const nuevos = normalizarComensales([...normalizarComensales(r.brief.comensales), ...normalizarComensales([body?.nombre])]);
      const upd = await sb
        .from("proyectos")
        .update({ brief_data: { ...r.brief, comensales: nuevos } })
        .eq("empresa_id", auth.empresa_id)
        .eq("id", id);
      if (upd.error) return NextResponse.json(errorResponse(upd.error.message), { status: 400 });
      return NextResponse.json(successResponse({ comensales: nuevos }));
    }

    if (accion === "dividir") {
      // Define cómo se cobra la cuenta: por comensal o en partes iguales.
      if (cobrosParciales.length > 0) {
        return NextResponse.json(
          errorResponse("Ya se cobró una parte de la mesa: no se puede cambiar la división."),
          { status: 409 }
        );
      }
      const modo = body?.modo === "iguales" ? "iguales" : body?.modo === "comensales" ? "comensales" : null;
      if (!modo) return NextResponse.json(errorResponse("Modo de división inválido."), { status: 400 });
      let division: Record<string, unknown> = { modo };
      if (modo === "iguales") {
        const partes = Math.floor(Number(body?.partes));
        if (!(partes >= 2 && partes <= 30)) {
          return NextResponse.json(errorResponse("Las partes tienen que ser entre 2 y 30."), { status: 400 });
        }
        division = { modo, partes };
      }
      const ahora = isoLocalPy(new Date());
      const upd = await sb
        .from("proyectos")
        .update({ metadata: { ...r.metadata, division }, last_activity_at: ahora, ultimo_movimiento_at: ahora })
        .eq("empresa_id", auth.empresa_id)
        .eq("id", id);
      if (upd.error) return NextResponse.json(errorResponse(upd.error.message), { status: 400 });
      return NextResponse.json(successResponse({ id, division }));
    }

    if (accion === "reabrir") {
      if (cobrosParciales.length > 0) {
        return NextResponse.json(
          errorResponse("Ya se cobró una parte de la mesa: no se puede reabrir."),
          { status: 409 }
        );
      }
      // La mesa volvió a pedir después de pedir la cuenta. Sacarla de Caja la
      // devuelve al salón y habilita rondas nuevas; no toca el stock, que ya
      // bajó al servir, ni el consumo cargado.
      if (r.mesa.facturacion_estado !== "pendiente_caja") {
        return NextResponse.json(successResponse({ id, ya_estaba: true }));
      }
      const ahora = isoLocalPy(new Date());
      const meta = marcarCanceladoDesdeCaja(r.metadata, ahora, auth.user?.email ?? null);
      const upd = await sb
        .from("proyectos")
        .update({
          metadata: { ...meta, mesa_cerrada_at: null, mesa_reabierta_at: ahora },
          last_activity_at: ahora,
          ultimo_movimiento_at: ahora,
        })
        .eq("empresa_id", auth.empresa_id)
        .eq("id", id);
      if (upd.error) return NextResponse.json(errorResponse(upd.error.message), { status: 400 });
      return NextResponse.json(successResponse({ id, ya_estaba: false }));
    }

    if (accion === "quitar_item") {
      if (r.mesa.facturacion_estado === "pendiente_caja") {
        return NextResponse.json(
          errorResponse("La mesa ya está en Caja: no se puede cambiar la cuenta."),
          { status: 409 }
        );
      }
      const indice = Number(body?.indice);
      const res = quitarItem(r.mesa.items, indice);
      if (!res.ok) return NextResponse.json(errorResponse(res.error), { status: 400 });
      // Lo que se saca de la cuenta vuelve al stock: se descontó al mandar la
      // ronda, y si no se sirve, los litros siguen en el barril.
      if (r.metadata.stock_descontado_en_mesa === true) {
        await devolverItem(sb, {
          empresaId: auth.empresa_id,
          sucursalId,
          mesa: r.mesa.mesa,
          mesaId: id,
          item: r.mesa.items[indice],
          createdBy: auth.usuarioCatalogId ?? null,
          usuarioNombre: firmaDeUsuario(auth),
        });
      }
      await guardarItems(sb, auth.empresa_id, id, r.brief, res.items);
      return NextResponse.json(successResponse({ items: res.items }));
    }

    if (accion === "corregir_item") {
      // Elimina o baja la cantidad de una línea de CUALQUIER ronda mientras la
      // cuenta no esté cobrada. Pide motivo, deja quién lo hizo, devuelve el
      // stock y genera un aviso de anulación para la cocina.
      if (r.mesa.facturacion_estado === "pendiente_caja") {
        return NextResponse.json(
          errorResponse("La mesa ya está en Caja: no se puede cambiar la cuenta."),
          { status: 409 }
        );
      }
      if (cobrosParciales.length > 0) {
        return NextResponse.json(
          errorResponse("Ya se cobró una parte de la mesa: no se puede corregir la cuenta."),
          { status: 409 }
        );
      }
      const motivo = String(body?.motivo ?? "").trim().slice(0, 200);
      if (motivo.length < 3) {
        return NextResponse.json(errorResponse("Escribí el motivo de la corrección."), { status: 400 });
      }
      const lineaId = typeof body?.linea_id === "string" ? body.linea_id : "";
      const indice = lineaId ? r.mesa.items.findIndex((x) => x.id === lineaId) : Number(body?.indice);
      if (!Number.isInteger(indice) || indice < 0 || indice >= r.mesa.items.length) {
        return NextResponse.json(errorResponse("Esa línea no existe."), { status: 400 });
      }
      const item = r.mesa.items[indice];
      const nueva = body?.cantidad == null ? 0 : Number(body.cantidad);
      if (!Number.isFinite(nueva) || nueva < 0 || nueva >= item.cantidad) {
        return NextResponse.json(
          errorResponse("La cantidad nueva tiene que ser menor a la actual (0 para eliminar la línea)."),
          { status: 400 }
        );
      }
      const quitada = item.cantidad - nueva;
      const items =
        nueva === 0
          ? r.mesa.items.filter((_, i) => i !== indice)
          : r.mesa.items.map((x, i) =>
              i === indice ? { ...x, cantidad: nueva, total_linea: x.cortesia ? 0 : nueva * x.precio_venta } : x
            );
      const firma = firmaDeUsuario(auth);
      if (r.metadata.stock_descontado_en_mesa === true) {
        await devolverItem(sb, {
          empresaId: auth.empresa_id,
          sucursalId,
          mesa: r.mesa.mesa,
          mesaId: id,
          item: { ...item, cantidad: quitada },
          createdBy: auth.usuarioCatalogId ?? null,
          usuarioNombre: firma,
        });
      }
      await guardarItems(sb, auth.empresa_id, id, r.brief, items);
      const previas = Array.isArray(r.metadata.correcciones_ronda) ? (r.metadata.correcciones_ronda as unknown[]) : [];
      const numero = previas.length + 1;
      const ahora = isoLocalPy(new Date());
      const upd = await sb
        .from("proyectos")
        .update({
          metadata: {
            ...r.metadata,
            correcciones_ronda: [
              ...previas,
              {
                n: numero,
                fecha: ahora,
                usuario: firma,
                ronda: item.ronda,
                producto: item.producto_nombre,
                cantidad_anterior: item.cantidad,
                cantidad_nueva: nueva,
                cantidad_anulada: quitada,
                motivo,
              },
            ],
          },
        })
        .eq("empresa_id", auth.empresa_id)
        .eq("id", id);
      if (upd.error) return NextResponse.json(errorResponse(upd.error.message), { status: 400 });
      return NextResponse.json(successResponse({ items, anulacion: numero }));
    }

    return NextResponse.json(errorResponse("Acción desconocida."), { status: 400 });
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/mesas/[id] POST]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo completar la acción."), { status: 500 });
  }
}
