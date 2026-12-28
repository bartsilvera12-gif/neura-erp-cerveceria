"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Loader2, Printer, Search, Trash2 } from "lucide-react";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import { useDialogos } from "@/components/ui/Dialogos";
import PickerProductos, { type ProductoMesa } from "@/components/mesas/PickerProductos";
import { tituloCuenta, lineasDeComensal, totalLineas } from "@/lib/mesas/mesas-domain";

/**
 * La cuenta de una mesa: lo pedido por ronda, agregar una ronda nueva,
 * imprimir su comanda y cerrar para cobrar en Caja.
 *
 * El stock baja al mandar cada ronda a la cocina. Cerrar NO cobra: manda el
 * pedido a Caja y lleva al cajero a la pantalla de venta con todo precargado,
 * que cobra y factura sin volver a tocar el stock.
 *
 * EL SALON NO COBRA. Cerrar la cuenta la manda a Caja y devuelve al salón: la
 * mesa le aparece al cajero en su propia pantalla (Caja → Por cobrar). Antes,
 * quien tenía permiso de Caja salía disparado a la pantalla de cobro, y eso
 * sacaba del salón en medio del servicio a quien sólo quería cerrar una mesa.
 */

type ItemMesa = {
  producto_id: string;
  producto_nombre: string;
  sku?: string | null;
  cantidad: number;
  precio_venta: number;
  total_linea: number;
  ronda: number;
  observacion?: string | null;
  comensales?: string[];
  id?: string;
  cortesia?: boolean;
};
type Mesa = {
  cobros_parciales?: Array<{ clave: string }>;
  comensales_mesa?: string[];
  id: string;
  mesa: string;
  modalidad: string;
  por_cliente?: boolean;
  rondas: number[];
  total: number;
  items: ItemMesa[];
  facturacion_estado: string | null;
};

const fmtGs = (n: number) => `Gs. ${Math.round(Number(n) || 0).toLocaleString("es-PY")}`;

export default function MesaDetallePage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = String(params?.id ?? "");
  const { avisar, confirmar, pedirTexto } = useDialogos();

  const [mesa, setMesa] = useState<Mesa | null>(null);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  // Ronda que se está armando, todavía no mandada.
  const [pendientes, setPendientes] = useState<
    Array<{ producto_id: string; nombre: string; cantidad: number; comensales: string[]; cortesia: boolean }>
  >([]);
  /** Comensales agregados en pantalla que todavía no tienen ningún ítem. */
  const [extras, setExtras] = useState<string[]>([]);
  const [nuevoComensal, setNuevoComensal] = useState("");
  /** Comensal elegido: lo que se cargue de la carta queda a su nombre hasta cambiarlo. */
  const [comensalActivo, setComensalActivo] = useState<string | null>(null);
  /** La carta se abre entera: en el salón se pide mirando, no tipeando. */
  const [pickerAbierto, setPickerAbierto] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const res = await fetchWithSupabaseSession(`/api/mesas/${id}`, { cache: "no-store" });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j?.success) {
        setError(j?.error ?? `No se pudo cargar la mesa (${res.status}).`);
        return;
      }
      setError(null);
      setMesa(j.data.mesa as Mesa);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error de red.");
    } finally {
      setCargando(false);
    }
  }, [id]);

  useEffect(() => { cargar(); }, [cargar]);

  /** Tocar el mismo producto dos veces suma cantidad, no agrega otra línea. */
  function agregarPendiente(p: ProductoMesa, cantidad = 1, cortesia = false) {
    // Si hay un comensal elegido, todo lo que se carga queda a su nombre.
    const asignados = comensalActivo ? [comensalActivo] : [];
    const clave = asignados.join("|").toLowerCase();
    setPendientes((prev) => {
      // Solo se suma si es el mismo producto Y el mismo comensal: dos personas no se juntan.
      const i = prev.findIndex(
        (x) =>
          x.producto_id === p.id &&
          x.cortesia === cortesia &&
          x.comensales.join("|").toLowerCase() === clave
      );
      if (i >= 0) {
        const copia = [...prev];
        copia[i] = { ...copia[i], cantidad: copia[i].cantidad + cantidad };
        return copia;
      }
      return [...prev, { producto_id: p.id, nombre: p.nombre, cantidad, comensales: asignados, cortesia }];
    });
  }

  function alternar(lista: string[], nombre: string): string[] {
    return lista.includes(nombre) ? lista.filter((x) => x !== nombre) : [...lista, nombre];
  }

  function agregarComensal(nombre: string) {
    const n = nombre.trim().replace(/\s+/g, " ").slice(0, 40);
    if (!n) return;
    setExtras((prev) => (prev.some((x) => x.toLowerCase() === n.toLowerCase()) ? prev : [...prev, n]));
    setComensalActivo(n);
    setNuevoComensal("");
    // Se guarda en la mesa para que no se pierda al actualizar la página.
    void fetchWithSupabaseSession(`/api/mesas/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accion: "agregar_comensal", nombre: n }),
    });
  }

  /** Asigna una línea ya cargada a uno o varios comensales (compartido = se divide). */
  async function asignar(indice: number, comensales: string[], lineaId?: string) {
    // Se refleja al instante SOLO en esa línea (por su id), sin esperar al servidor.
    setMesa((m) =>
      m
        ? { ...m, items: m.items.map((x, k) => ((lineaId ? x.id === lineaId : k === indice) ? { ...x, comensales } : x)) }
        : m
    );
    const res = await fetchWithSupabaseSession(`/api/mesas/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accion: "asignar_comensales", indice, comensales, linea_id: lineaId }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j?.success) {
      await avisar({ mensaje: j?.error ?? "No se pudo asignar.", tono: "peligro" });
      return;
    }
    await cargar();
  }

  /**
   * Manda la ronda a la cocina. El stock se descuenta ACÁ, al servir.
   *
   * Si no alcanza, el servidor devuelve 409 con el detalle y no guarda nada: el
   * mozo ve qué falta y decide. Servir igual deja el stock en 0 y el faltante
   * queda registrado en el movimiento — a la una de la mañana, con el cliente
   * esperando, esa decisión es del bar y no del sistema.
   */
  async function mandarRonda(permitirSinStock = false) {
    if (pendientes.length === 0) return;
    setGuardando(true);
    try {
      const res = await fetchWithSupabaseSession(`/api/mesas/${id}/rondas`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: pendientes.map((p) => ({
            producto_id: p.producto_id,
            cantidad: p.cantidad,
            comensales: p.comensales,
            cortesia: p.cortesia,
          })),
          permitir_sin_stock: permitirSinStock,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.status === 409 && Array.isArray(j?.faltantes) && j.faltantes.length > 0) {
        const detalle = (j.faltantes as Array<{ nombre: string; stock_actual: number; solicitado: number }>)
          .map((f) => `${f.nombre}: hay ${f.stock_actual}, hacen falta ${f.solicitado}`)
          .join("\n");
        const igual = await confirmar({
          titulo: "No alcanza el stock",
          mensaje: `${detalle}\n\n¿Servir igual? El stock queda en cero y el faltante queda registrado.`,
          confirmar: "Servir igual",
          tono: "peligro",
        });
        if (igual) {
          setGuardando(false);
          await mandarRonda(true);
        }
        return;
      }
      if (!res.ok || !j?.success) {
        await avisar({ mensaje: j?.error ?? "No se pudo agregar la ronda.", tono: "peligro" });
        return;
      }
      setPendientes([]);
      // La comanda se abre sola: es el motivo de mandar la ronda.
      try {
        window.open(`/api/mesas/${id}/comanda?ronda=${j.data.ronda}&auto=1`, "_blank", "noopener");
      } catch { /* bloqueador de pop-ups: queda el botón de imprimir en la ronda */ }
      await cargar();
    } finally {
      setGuardando(false);
    }
  }

  /** Elimina o baja la cantidad de una línea de cualquier ronda: pide cantidad, motivo y confirmación. */
  async function quitar(indice: number) {
    const it = mesa?.items[indice];
    if (!it) return;
    const txt = await pedirTexto({
      titulo: `Corregir ${it.producto_nombre} (ronda ${it.ronda})`,
      mensaje: `Hoy hay ${it.cantidad}. ¿Cuántas quedan? Escribí 0 para eliminar la línea.`,
      valorInicial: "0",
      confirmar: "Seguir",
    });
    if (txt === null) return;
    const nueva = Number(txt.replace(",", "."));
    if (!Number.isFinite(nueva) || nueva < 0 || nueva >= it.cantidad) {
      await avisar({ mensaje: `La cantidad tiene que ser menor a ${it.cantidad} (0 para eliminar).`, tono: "peligro" });
      return;
    }
    const motivo = await pedirTexto({
      titulo: "Motivo de la corrección",
      mensaje: "Escribí por qué se corrige. Queda registrado con tu nombre.",
      minimo: 3,
      placeholder: "Motivo de la corrección (obligatorio)",
      confirmar: "Seguir",
    });
    if (motivo === null) return;
    const seguro = await confirmar({
      titulo: "Confirmar corrección",
      mensaje:
        nueva === 0
          ? `Se elimina ${it.cantidad}× ${it.producto_nombre} de la ronda ${it.ronda}, se devuelve el stock y se imprime un aviso de anulación para la cocina.`
          : `${it.producto_nombre} de la ronda ${it.ronda} pasa de ${it.cantidad} a ${nueva}. Se devuelve el stock y se imprime un aviso de anulación para la cocina.`,
      confirmar: "Corregir",
      tono: "peligro",
    });
    if (!seguro) return;
    const res = await fetchWithSupabaseSession(`/api/mesas/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accion: "corregir_item", linea_id: it.id, indice, cantidad: nueva, motivo }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j?.success) {
      await avisar({ mensaje: j?.error ?? "No se pudo quitar.", tono: "peligro" });
      return;
    }
    try {
      window.open(`/api/mesas/${id}/comanda?anulacion=${j.data.anulacion}&auto=1`, "_blank", "noopener");
    } catch { /* bloqueador de pop-ups */ }
    await cargar();
  }

  async function cerrar() {
    if (!mesa) return;
    const seguir = await confirmar({
      titulo: `Cerrar ${tituloCuenta(mesa.modalidad, mesa.mesa, mesa.por_cliente === true)}`,
      mensaje: `Total ${fmtGs(mesa.total)}. Va a Caja para cobrarse; después no se le puede agregar nada más.`,
      confirmar: "Cerrar y mandar a Caja",
    });
    if (!seguir) return;
    setGuardando(true);
    try {
      const res = await fetchWithSupabaseSession(`/api/mesas/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accion: "cerrar" }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j?.success) {
        await avisar({ mensaje: j?.error ?? "No se pudo cerrar la mesa.", tono: "peligro" });
        return;
      }
      // Cerrar la mesa NO es cobrarla, y el salón no es la caja: el que atiende
      // se queda en el salón y la mesa le aparece al cajero en su pantalla. Ir
      // a cobrar desde acá sacaba al mozo del salón en medio del servicio.
      await avisar({
        mensaje: `${tituloCuenta(mesa.modalidad, mesa.mesa, mesa.por_cliente === true)} quedó en Caja esperando cobro.`,
      });
      router.push("/ventas/mesas");
    } finally {
      setGuardando(false);
    }
  }

  if (cargando) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-slate-400">
        <Loader2 className="h-4 w-4 animate-spin" /> Cargando…
      </div>
    );
  }
  if (!mesa) {
    return (
      <div className="space-y-3 p-6">
        <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error ?? "Mesa no encontrada."}
        </p>
        <Link href="/ventas/mesas" className="text-sm text-[#4FAEB2] hover:underline">← Volver al salón</Link>
      </div>
    );
  }

  const enCaja = mesa.facturacion_estado === "pendiente_caja";
  const yaSeCobroAlgo = (mesa.cobros_parciales ?? []).length > 0;
  const comensales = [
    ...new Set([
      ...mesa.items.flatMap((it) => it.comensales ?? []),
      ...pendientes.flatMap((p) => p.comensales),
      ...(mesa.comensales_mesa ?? []),
      ...extras,
    ]),
  ];
  const sinAsignar = mesa.items.filter((it) => (it.comensales ?? []).length === 0);
  const chip = (activo: boolean) =>
    `rounded-full border px-2 py-0.5 text-[11px] font-medium ${
      activo
        ? "border-[#4FAEB2] bg-[#4FAEB2] text-white"
        : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
    }`;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link href="/ventas/mesas" className="text-xs text-slate-400 hover:text-slate-600">
            ← Salón
          </Link>
          <h1 className="mt-1 flex items-center gap-2 text-lg font-semibold tracking-tight text-slate-900">
            {tituloCuenta(mesa.modalidad, mesa.mesa, mesa.por_cliente === true)}
            {mesa.modalidad !== "local" && (
              // El mozo tiene que ver de un vistazo que esta cuenta se lleva.
              <span className="rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-amber-900">
                Para llevar
              </span>
            )}
          </h1>
          <p className="mt-0.5 text-xs text-slate-500">
            {mesa.rondas.length} {mesa.rondas.length === 1 ? "ronda" : "rondas"} ·{" "}
            <span className="font-semibold text-slate-700">{fmtGs(mesa.total)}</span>
          </p>
        </div>
        <button
          type="button"
          onClick={cerrar}
          disabled={guardando || mesa.items.length === 0 || enCaja}
          className="shrink-0 rounded-lg bg-[#4FAEB2] px-4 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-[#3F8E91] disabled:opacity-50"
        >
          {enCaja ? "Esperando a la Caja" : "Cerrar y mandar a Caja"}
        </button>
      </div>

      {enCaja && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          La cuenta ya está cerrada y esperando cobro en Caja → Por cobrar. No se le puede agregar
          nada más.
        </p>
      )}

      {/* Consumo por comensal: cada persona con sus productos y su subtotal */}
      {(comensales.length > 0 || sinAsignar.length > 0) && (
        <div className="space-y-3">
          {comensales.map((c) => {
            const lineas = mesa.items
              .map((it, i) => ({ it, i }))
              .filter(({ it }) => (it.comensales ?? []).includes(c));
            const subtotal = totalLineas(lineasDeComensal(mesa.items.map((x) => ({ ...x, sku: x.sku ?? null })), c));
            const pend = pendientes.filter((p) => p.comensales.includes(c));
            return (
              <div key={c} className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-2">
                  <span className="text-sm font-semibold text-slate-800">{c}</span>
                  <span className="flex items-center gap-3">
                    <span className="text-xs text-slate-500">
                      Subtotal <strong className="tabular-nums text-slate-800">{fmtGs(subtotal)}</strong>
                    </span>
                    {!enCaja && (
                      <button
                        type="button"
                        onClick={() => {
                          setComensalActivo(c);
                          setPickerAbierto(true);
                        }}
                        className="rounded-lg bg-[#4FAEB2] px-2.5 py-1 text-xs font-semibold text-white hover:bg-[#3F8E91]"
                      >
                        Agregar producto
                      </button>
                    )}
                  </span>
                </div>
                <ul className="divide-y divide-slate-100">
                  {lineas.map(({ it, i }) => (
                    <li key={`${c}-${it.id ?? i}`} className="flex items-center justify-between gap-2 px-4 py-1.5 text-sm">
                      <span className="text-slate-700">
                        <strong className="tabular-nums">{it.cantidad}×</strong> {it.producto_nombre}
                        {(it.comensales ?? []).length > 1 && (
                          <span className="ml-2 text-[11px] text-slate-400">(compartido con {(it.comensales ?? []).length - 1})</span>
                        )}
                        {it.cortesia && (
                          <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                            Regalo / Sin costo
                          </span>
                        )}
                      </span>
                      <span className="flex items-center gap-3">
                        <span className="tabular-nums text-slate-600">{fmtGs(it.total_linea)}</span>
                        {!enCaja && !yaSeCobroAlgo && (
                          <button
                            type="button"
                            onClick={() => quitar(i)}
                            title="Quitar de la cuenta"
                            className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                  {pend.map((p, k) => (
                    <li key={`p-${k}`} className="px-4 py-1.5 text-sm italic text-slate-400">
                      {p.cantidad}× {p.nombre} — por mandar a la cocina
                    </li>
                  ))}
                  {lineas.length === 0 && pend.length === 0 && (
                    <li className="px-4 py-2 text-xs text-slate-400">Todavía no pidió nada.</li>
                  )}
                </ul>
              </div>
            );
          })}
          {sinAsignar.length > 0 && (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-2 text-xs text-slate-500">
              Sin asignar: {sinAsignar.map((it) => `${it.cantidad}× ${it.producto_nombre}`).join(", ")} ·{" "}
              <strong className="tabular-nums">{fmtGs(sinAsignar.reduce((a, x) => a + x.total_linea, 0))}</strong>
            </div>
          )}
          <p className="text-right text-sm text-slate-600">
            Total de la mesa: <strong className="tabular-nums text-slate-900">{fmtGs(mesa.total)}</strong>
          </p>
        </div>
      )}

      {/* Comensales: alta de nombres */}
      {!yaSeCobroAlgo && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Comensales</h2>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={nuevoComensal}
              onChange={(e) => setNuevoComensal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  agregarComensal(nuevoComensal);
                }
              }}
              placeholder="Nombre del comensal"
              className="w-44 rounded-lg border border-slate-200 px-2 py-1 text-xs"
            />
            <button
              type="button"
              onClick={() => agregarComensal(nuevoComensal)}
              className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50"
            >
              Agregar comensal
            </button>
            <button
              type="button"
              onClick={() => agregarComensal(`Persona ${comensales.length + 1}`)}
              className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50"
            >
              + Persona {comensales.length + 1}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">
            Cargá el nombre de cada comensal y usá «Agregar producto» dentro de su sección: lo que elijas queda
            a su nombre. Después mandá lo nuevo a la cocina; las comandas llevan solo lo nuevo. En Caja → Por cobrar
            se cobra cada comensal por separado o la mesa completa.
          </p>
        </div>
      )}

      {/* Lo ya pedido, agrupado por ronda */}
      <div className="space-y-3">
        {mesa.rondas.map((nro) => (
          <div key={nro} className="rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Ronda {nro}
              </span>
              <a
                href={`/api/mesas/${id}/comanda?ronda=${nro}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4FAEB2] hover:underline"
              >
                <Printer className="h-3.5 w-3.5" aria-hidden /> Comanda
              </a>
            </div>
            <ul className="divide-y divide-slate-100">
              {mesa.items.map((it, i) =>
                it.ronda !== nro ? null : (
                  <li key={`${nro}-${i}`} className="flex items-center justify-between gap-2 px-4 py-2 text-sm">
                    <span className="text-slate-700">
                      <strong className="tabular-nums">{it.cantidad}×</strong> {it.producto_nombre}
                      {it.cortesia && (
                        <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                          Regalo / Sin costo
                        </span>
                      )}
                      {it.observacion && (
                        <span className="block text-[11px] italic text-slate-500">{it.observacion}</span>
                      )}
                      {comensales.length > 0 && (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {comensales.map((c) => {
                            const activo = (it.comensales ?? []).includes(c);
                            return (
                              <button
                                key={c}
                                type="button"
                                disabled={yaSeCobroAlgo}
                                onClick={() => asignar(i, alternar(it.comensales ?? [], c), it.id)}
                                className={chip(activo)}
                              >
                                {c}
                              </button>
                            );
                          })}
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-3">
                      <span className="tabular-nums text-slate-600">{fmtGs(it.total_linea)}</span>
                      {!enCaja && !yaSeCobroAlgo && (
                        <button
                          type="button"
                          onClick={() => quitar(i)}
                          title="Quitar de la cuenta"
                          className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      )}
                    </span>
                  </li>
                )
              )}
            </ul>
          </div>
        ))}
        {mesa.items.length === 0 && (
          <p className="rounded-xl border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-400">
            La mesa está vacía. Agregá la primera ronda abajo.
          </p>
        )}
      </div>

      {/* Ronda nueva */}
      {!enCaja && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Agregar ronda
          </h2>

          {/* Un botón del ancho de la fila, no un campo de texto: lo que
              abre es la carta entera. */}
          <button
            type="button"
            onClick={() => setPickerAbierto(true)}
            className="flex w-full items-center gap-2 rounded-lg border border-dashed border-slate-300 px-3 py-3 text-left text-sm text-slate-500 transition-colors hover:border-[#4FAEB2] hover:bg-[#4FAEB2]/5 hover:text-slate-700"
          >
            <Search className="h-4 w-4 text-slate-400" aria-hidden />
            Elegir de la carta…
          </button>

          {pendientes.length > 0 && (
            <ul className="mt-3 divide-y divide-slate-100 rounded-lg border border-slate-200">
              {pendientes.map((p, i) => (
                <li key={`${p.producto_id}-${p.cortesia ? "c" : "n"}-${i}`} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                  <span className="text-slate-700">
                    {p.nombre}
                    {p.cortesia && (
                      <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                        Regalo / Sin costo
                      </span>
                    )}
                    {comensales.length > 0 && (
                      <span className="mt-1 flex flex-wrap gap-1">
                        {comensales.map((c) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() =>
                              setPendientes((prev) =>
                                prev.map((x, j) => (j === i ? { ...x, comensales: alternar(x.comensales, c) } : x))
                              )
                            }
                            className={chip(p.comensales.includes(c))}
                          >
                            {c}
                          </button>
                        ))}
                      </span>
                    )}
                  </span>
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setPendientes((prev) =>
                          prev.map((x, j) => (j === i ? { ...x, cantidad: Math.max(1, x.cantidad - 1) } : x))
                        )
                      }
                      className="h-6 w-6 rounded border border-slate-200 text-slate-600 hover:bg-slate-50"
                    >
                      −
                    </button>
                    <span className="w-6 text-center tabular-nums">{p.cantidad}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setPendientes((prev) =>
                          prev.map((x, j) => (j === i ? { ...x, cantidad: x.cantidad + 1 } : x))
                        )
                      }
                      className="h-6 w-6 rounded border border-slate-200 text-slate-600 hover:bg-slate-50"
                    >
                      +
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendientes((prev) => prev.filter((_, j) => j !== i))}
                      className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}

          <button
            type="button"
            onClick={() => mandarRonda()}
            disabled={pendientes.length === 0 || guardando}
            className="mt-3 w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-40 sm:w-auto"
          >
            {guardando ? "Mandando…" : "Mandar a la cocina e imprimir comanda"}
          </button>
        </div>
      )}
      <PickerProductos
        abierto={pickerAbierto}
        onCerrar={() => setPickerAbierto(false)}
        onAgregar={(p, cantidad, cortesia) => agregarPendiente(p, cantidad, cortesia)}
      />
    </div>
  );
}
