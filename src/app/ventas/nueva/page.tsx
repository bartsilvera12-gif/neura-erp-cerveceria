"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import NuevaEntidadBancariaInline from "@/components/ui/NuevaEntidadBancariaInline";
import Link from "next/link";
import NuevoClienteRapidoModal, { type NuevoClienteCreado } from "./NuevoClienteRapidoModal";
import { useRouter } from "next/navigation";
import MontoInput from "@/components/ui/MontoInput";
import ProductPickerModal, { type ProductoPickerItem, type AgregarVentaPayload } from "@/components/inventario/ProductPickerModal";
import { saveVenta, type FaltanteStock } from "@/lib/ventas/storage";
import PanelComanda, {
  COMANDA_VACIA,
  comandaParaGuardar,
  errorComanda,
  leerPreferenciaComanda,
  type DatosComanda,
} from "@/components/ventas/PanelComanda";
import { getProductos } from "@/lib/inventario/storage";
import { generarYAbrirRecibo } from "@/lib/recibos/client";
import type {
  TipoIvaVenta,
  TipoVenta,
  MonedaVenta,
  LineaVenta,
  MetodoPago,
  MetodoPagoSimple,
  PagosDesglose,
  TipoPrecioVenta,
} from "@/lib/ventas/types";
import {
  METODOS_PAGO_SIMPLES,
  METODO_PAGO_LABEL,
  totalDesglose,
} from "@/lib/ventas/types";
import { errorDesglose } from "@/lib/ventas/pago-mixto";
import type { Producto } from "@/lib/inventario/types";

import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  ChevronDown,
  CreditCard,
  Image as ImageIcon,
  Landmark,
  Plus,
  Search,
  Split,
  X,
} from "lucide-react";
import NumeroInput from "@/components/ui/NumeroInput";

// ── Helpers ────────────────────────────────────────────────────────────────────

function formatGs(valor: number) {
  return `Gs. ${Math.round(valor).toLocaleString("es-PY")}`;
}

/**
 * IVA INCLUIDO: el precio de venta ya contiene el IVA. `total` es precio × cantidad
 * (= total de la línea). El IVA se desglosa desde adentro, NO se suma encima.
 *   EXENTA → 0 · 5% → total - total/1.05 · 10% → total - total/1.10
 */
function calcIva(tipo: TipoIvaVenta, total: number) {
  if (tipo === "EXENTA") return 0;
  if (tipo === "5%")     return total - total / 1.05;
  return total - total / 1.10;
}

/**
 * Precio unitario (Gs.) según el tipo elegido, con fallbacks:
 *  minorista → precio_venta;
 *  mayorista → precio_mayorista (>0) o fallback a precio_venta;
 *  costo     → costo_promedio.
 */
function precioPorTipo(p: Producto, tipo: TipoPrecioVenta): number {
  if (tipo === "mayorista") return p.precio_mayorista != null && p.precio_mayorista > 0 ? p.precio_mayorista : p.precio_venta;
  if (tipo === "distribuidor") return p.precio_distribuidor != null && p.precio_distribuidor > 0 ? p.precio_distribuidor : p.precio_venta;
  if (tipo === "costo") return p.costo_promedio ?? 0; // histórico: ya no se ofrece en la UI
  return p.precio_venta;
}

/** Cuántos resultados pide el buscador: por texto alcanza con los primeros. */
const COMBO_LIMITE_TEXTO = 20;
/** Con una categoría elegida se lista la categoría entera (tope del endpoint). */
const COMBO_LIMITE_CATEGORIA = 100;

/**
 * ¿Este producto maneja stock real? Un producto del Menú preparado al vender no
 * tiene existencias propias (sale de la receta), así que no se puede bloquear
 * por stock 0. Uno con `produccion_previa` sí: se produjo antes y se stockeó.
 */
function manejaStock(p: { controla_stock?: boolean; modo_receta?: string }): boolean {
  if (p.controla_stock !== false) return true;
  return p.modo_receta === "produccion_previa";
}

const tipoPrecioLabel: Record<TipoPrecioVenta, string> = {
  minorista: "Minorista",
  mayorista: "Mayorista",
  distribuidor: "Distribuidor",
  costo: "Al costo",
};

// ── Estilos ────────────────────────────────────────────────────────────────────

const inputClass =
  "w-full border border-slate-200 rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-[#0EA5E9] focus:outline-none bg-white text-sm";
const labelClass = "block text-sm font-medium text-slate-700 mb-1.5";

// ── Sub-componentes ───────────────────────────────────────────────────────────

/** Miniatura del producto, con un marcador cuando no hay imagen o no carga. */
function ProductoThumb({ url, alt }: { url?: string | null; alt: string }) {
  const [err, setErr] = useState(false);
  if (!url || err) {
    return (
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-slate-100 bg-slate-50 text-slate-300">
        <ImageIcon className="h-4 w-4" aria-hidden />
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt={alt}
      loading="lazy"
      onError={() => setErr(true)}
      className="h-10 w-10 shrink-0 rounded-md border border-slate-100 object-cover"
    />
  );
}

/** Filtro de categoría del buscador: desplegable con su propia búsqueda. */
function CategoriaCombo({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (id: string) => void;
  options: { id: string; nombre: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQ("");
      }
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const selected = options.find((o) => o.id === value) ?? null;
  const nq = q.trim().toLowerCase();
  const filtradas = nq ? options.filter((o) => o.nombre.toLowerCase().includes(nq)) : options;

  return (
    <div ref={wrapRef} className="relative sm:w-56">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex h-12 w-full items-center justify-between gap-2 rounded-xl border-2 bg-white px-3 text-sm outline-none transition-all ${
          open || selected
            ? "border-[#4FAEB2] text-slate-800 ring-4 ring-[#4FAEB2]/15"
            : "border-[#0EA5E9]/30 text-slate-700 hover:border-[#4FAEB2]/60"
        }`}
      >
        <span className="truncate">{selected ? selected.nombre : "Todas las categorías"}</span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-full min-w-[16rem] overflow-hidden rounded-xl border-2 border-[#4FAEB2]/25 bg-white shadow-[0_16px_40px_-12px_rgba(15,23,42,0.28)]">
          <div className="relative border-b border-slate-100 p-2">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[#4FAEB2]" aria-hidden />
            <input
              ref={inputRef}
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscar categoría…"
              className="h-9 w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-sm text-slate-800 outline-none focus:border-[#4FAEB2] focus:ring-2 focus:ring-[#4FAEB2]/15"
            />
          </div>
          <ul className="max-h-72 overflow-y-auto py-1">
            <li>
              <button
                type="button"
                onClick={() => { onChange(""); setOpen(false); setQ(""); }}
                className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                  !value ? "bg-[#4FAEB2]/10 font-semibold text-[#3F8E91]" : "text-slate-700 hover:bg-slate-50"
                }`}
              >
                Todas las categorías
              </button>
            </li>
            {filtradas.length === 0 ? (
              <li className="px-3 py-2 text-center text-xs text-slate-400">Sin resultados.</li>
            ) : (
              filtradas.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => { onChange(c.id); setOpen(false); setQ(""); }}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                      value === c.id
                        ? "bg-[#4FAEB2]/10 font-semibold text-[#3F8E91]"
                        : "text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    <span className="truncate">{c.nombre}</span>
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className={`flex border border-slate-200 rounded-lg overflow-hidden ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(opt.value)}
          className={`flex-1 py-2 text-sm font-medium transition-colors ${
            value === opt.value
              ? "bg-[#0EA5E9] text-white"
              : "bg-white text-slate-600 hover:bg-slate-50"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs font-semibold text-gray-400 uppercase tracking-widest mb-3">
      {children}
    </p>
  );
}

const ivaLabel: Record<TipoIvaVenta, string> = {
  EXENTA: "Exenta",
  "5%":   "5%",
  "10%":  "10%",
};

// ── Componente principal ───────────────────────────────────────────────────────

export default function NuevaVentaPage() {
  const router = useRouter();

  // ── Estado global ──────────────────────────────────────────────────────────
  const [items, setItems]           = useState<LineaVenta[]>([]);
  const [errorLinea, setErrorLinea] = useState<string | null>(null);
  const [errorVenta, setErrorVenta] = useState<string | null>(null);
  // Comanda a la barra/cocina (ver `PanelComanda`): se manda junto con la venta.
  const [comandaActiva, setComandaActiva] = useState(false);
  const [comanda, setComanda] = useState<DatosComanda>(COMANDA_VACIA);
  // La preferencia vive en localStorage, que no existe en el server: se lee
  // después de montar para no romper la hidratación.
  useEffect(() => { setComandaActiva(leerPreferenciaComanda()); }, []);
  // Venta sin stock: faltantes devueltos por el backend + modal de confirmación.
  const [faltantes, setFaltantes] = useState<FaltanteStock[]>([]);
  const [confirmSinStockOpen, setConfirmSinStockOpen] = useState(false);
  // Panel post-venta: tras confirmar, ofrece abrir ticket y (si aplica) nota de remisión.
  const [postVenta, setPostVenta] = useState<{
    id: string;
    numero: string;
    generaNota: boolean;
    credito: boolean;
    facturaId?: string | null;
    numeroFactura?: string | null;
    facturaWarning?: string | null;
  } | null>(null);
  // Guard anti doble-submit: estado para UI (botón/spinner) + ref para bloqueo síncrono
  // inmediato (React puede tardar en aplicar el estado; el ref corta el segundo disparo ya).
  const [guardando, setGuardando] = useState(false);
  const isSubmittingRef = useRef(false);

  // Facturación de un pedido enviado a Caja (?pedido_id=...). Precarga items + cliente.
  const [pedidoId, setPedidoId] = useState<string | null>(null);
  // Cobro de una parte de la mesa (un comensal o una parte igual): ?parte=c:Persona 1
  const [pedidoParte, setPedidoParte] = useState<string | null>(null);
  const [pedidoNumero, setPedidoNumero] = useState<string | null>(null);
  /**
   * El pedido ya tiene venta.
   *
   * Pasa al volver atrás después de cobrar, al abrir un link viejo o al tener
   * la pantalla abierta mientras otro cobra la misma mesa. Antes esto se
   * descubría recién al apretar "Confirmar venta": el servidor lo rechazaba y
   * la pantalla mostraba un error rojo con el botón todavía invitando a
   * apretar de nuevo.
   */
  const [pedidoFacturado, setPedidoFacturado] = useState<{ venta_id: string | null; numero: string | null } | null>(null);

  // ── Condiciones de la venta ───────────────────────────────────────────────
  // Instancia dedicada: siempre Guaraníes.
  const moneda: MonedaVenta = "GS";

  // Contado / Crédito (campos ya existentes en `ventas`: tipo_venta + plazo_dias).
  const [tipoVenta, setTipoVenta] = useState<TipoVenta>("CONTADO");
  const [plazoDias, setPlazoDias] = useState("");
  /**
   * Tipo de documento a emitir:
   *  - "factura": puente venta→factura activo → tras confirmar, redirect a
   *    /facturas/[id]?auto=1 (arranca pipeline SIFEN).
   *  - "ticket": NO emite factura ERP. Se registra la venta y se imprime el
   *    ticket comanda; queda un modal post-venta con acciones opcionales.
   * Default "factura" para no cambiar el comportamiento existente por accidente.
   */
  const [tipoDocumento, setTipoDocumento] = useState<"factura" | "ticket">("factura");

  // Cliente (opcional). Si se selecciona, se envía cliente_id al crear la venta.
  type ClienteLite = { id: string; label: string; ruc: string | null; usa_nota_remision: boolean; nivel_precio: "minorista" | "mayorista" | "distribuidor" };
  const [clientes, setClientes] = useState<ClienteLite[]>([]);
  const [clienteId, setClienteId] = useState("");
  const [clienteQuery, setClienteQuery] = useState("");
  const [modalNuevoCliente, setModalNuevoCliente] = useState(false);
  const [clienteOpen, setClienteOpen] = useState(false);
  const clienteContainerRef = useRef<HTMLDivElement>(null);
  // Nota de remisión: activada si el cliente la usa; toggle manual solo con cliente.
  const [generaNotaRemision, setGeneraNotaRemision] = useState(false);

  // ── Cobro (solo CONTADO, no se persiste — solo ayuda al cajero) ───────────
  const [montoRecibido, setMontoRecibido] = useState("");
  const [metodoPago, setMetodoPago] = useState<MetodoPago>("efectivo");
  /**
   * Reparto del cobro mixto, como texto: se tipea, así que no puede vivir como
   * número (ver `NumeroInput` — un campo numérico controlado contra un número
   * no se deja vaciar).
   */
  const [mixto, setMixto] = useState<Record<MetodoPagoSimple, string>>({
    efectivo: "",
    transferencia: "",
    tarjeta: "",
  });

  // ── Detalle de cobro (conciliación bancaria) ──────────────────────────────
  const [entidades, setEntidades] = useState<{ id: string; codigo: string | null; nombre: string; tipo: string | null }[]>([]);
  const [pagoEntidadId, setPagoEntidadId] = useState("");
  const [pagoReferencia, setPagoReferencia] = useState("");
  const [pagoTitular, setPagoTitular] = useState("");
  const [pagoObservacion] = useState("");
  // Modal de cobro (transferencia / tarjeta) + buscador de entidad.
  const [cobroModalOpen, setCobroModalOpen] = useState(false);
  const [entidadQuery, setEntidadQuery] = useState("");

  // ── Buscador de producto (server-side sobre todo el catálogo) ──────────────
  // Elegir un resultado agrega la línea de una: no hay formulario intermedio.
  const [comboQuery,       setComboQuery]       = useState("");
  const [comboOpen,        setComboOpen]        = useState(false);
  const [comboHighlight,   setComboHighlight]   = useState(-1);
  const [comboHits,        setComboHits]        = useState<Producto[]>([]);
  const [comboBuscando,    setComboBuscando]    = useState(false);
  const [comboCategoriaId, setComboCategoriaId] = useState("");
  const [categorias,       setCategorias]       = useState<{ id: string; nombre: string }[]>([]);
  const comboInputRef     = useRef<HTMLInputElement>(null);
  const comboContainerRef = useRef<HTMLDivElement>(null);
  const comboTimerRef     = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Modal buscador (F3) ────────────────────────────────────────────────────
  const [pickerOpen, setPickerOpen] = useState(false);

  // ── Caja del turno (multi-caja): a qué caja se imputa la venta ──────────────
  // Sin caja abierta NO se cobra al contado: esa plata no entraría a ningún
  // arqueo y el cierre del turno no cerraría. Con 1 se autoselecciona; con
  // varias, el cajero elige antes de cobrar. Una sucursal que no opera caja
  // (la fábrica) no queda bloqueada.
  const [cajasAbiertas, setCajasAbiertas] = useState<{ id: string; numero_caja: number }[]>([]);
  const [cajaVentaId, setCajaVentaId] = useState<string | null>(null);
  const [manejaCaja, setManejaCaja] = useState(true);
  useEffect(() => {
    (async () => {
      try {
        const r = await fetch("/api/caja/abiertas", { credentials: "include", cache: "no-store" });
        const j = await r.json();
        const cajas = (j?.data?.cajas ?? []) as { id: string; numero_caja: number }[];
        setCajasAbiertas(cajas);
        setManejaCaja(j?.data?.maneja_caja !== false);
        if (cajas.length === 1) setCajaVentaId(cajas[0]!.id);
      } catch { /* si no se puede consultar, el servidor igual valida al cobrar */ }
    })();
  }, []);
  /** Caja cerrada en una sucursal que sí opera caja: no se puede cobrar al contado. */
  const cajaCerrada = manejaCaja && cajasAbiertas.length === 0;

  function pickerToProducto(p: ProductoPickerItem): Producto {
    return {
      id: p.id,
      nombre: p.nombre,
      sku: p.sku,
      tipo_iva: p.tipo_iva,
      precio_venta: p.precio_venta,
      precio_mayorista: p.precio_mayorista ?? null,
      precio_distribuidor: p.precio_distribuidor ?? null,
      stock_actual: p.stock_actual,
      unidad_medida: p.unidad_medida,
      costo_promedio: p.costo_promedio ?? 0,
      stock_minimo: 0,
      metodo_valuacion: "CPP",
      codigo_barras: p.codigo_barras,
      codigo_barras_interno: p.codigo_barras_interno,
      imagen_path: p.imagen_path ?? null,
      imagen_url: p.imagen_url,
      // Sin estas banderas, un producto del Menú (controla_stock=false) entraba
      // al catálogo local como si manejara stock y las validaciones lo trataban
      // como agotado.
      controla_stock: p.controla_stock,
      modo_receta: p.modo_receta,
      es_vendible: true,
    };
  }

  /**
   * Agregado directo desde el modal: arma la LineaVenta usando la misma
   * logica que handleAgregarLinea pero con datos del modal, sin pasar
   * por el form inline. Mantiene el modal abierto si todo OK.
   */
  function handleAgregarDesdePicker(payload: AgregarVentaPayload): boolean {
    const { producto: p, cantidad, precio_input, iva, tipo_precio } = payload;
    const precioPyg = precio_input;
    // Verificar stock vs lo ya cargado SOLO si el producto controla stock.
    // Venta sin stock (Fase 5): NO se bloquea por falta de stock al agregar; la
    // confirmación se pide al registrar la venta. El Menú (controla_stock=false) tampoco valida.
    // IVA incluido: el total de la línea es precio × cantidad; el IVA se desglosa
    // desde adentro y el subtotal (base imponible) = total − IVA.
    const totalLinea = cantidad * precioPyg;
    const montoIva = calcIva(iva, totalLinea);
    const subtotal = totalLinea - montoIva;

    setItems((prev) => [
      ...prev,
      {
        producto_id: p.id,
        producto_nombre: p.nombre,
        sku: p.sku,
        cantidad,
        precio_venta_original: precio_input,
        precio_venta: precioPyg,
        tipo_iva: iva,
        tipo_precio,
        subtotal,
        monto_iva: montoIva,
        total_linea: totalLinea,
      },
    ]);
    setErrorVenta(null);
    return true;
  }

  // Precarga al facturar un pedido (Caja): lee ?pedido_id=, trae el pedido y carga sus
  // items + cliente en el carrito. NO crea nada acá; la venta se genera al confirmar.
  useEffect(() => {
    let cancelled = false;
    let pid: string | null = null;
    let parte: string | null = null;
    try {
      const qs = new URLSearchParams(window.location.search);
      pid = qs.get("pedido_id");
      parte = qs.get("parte");
    } catch { pid = null; }
    if (!pid) return;
    setPedidoId(pid);
    if (parte) setPedidoParte(parte);
    (async () => {
      try {
        const [res, prodList, resParte] = await Promise.all([
          fetch(`/api/proyectos/${pid}`, { credentials: "include", cache: "no-store" }),
          getProductos().catch(() => [] as Producto[]),
          parte
            ? fetch(`/api/mesas/${pid}/parte?clave=${encodeURIComponent(parte)}`, { credentials: "include", cache: "no-store" })
            : Promise.resolve(null),
        ]);
        const j = await res.json();
        if (cancelled || !j?.success || !j.data?.proyecto) return;
        const jParte = resParte ? await resParte.json().catch(() => null) : null;
        const lineasParte: Record<string, unknown>[] | null =
          jParte?.success && Array.isArray(jParte.data?.lineas) ? jParte.data.lineas : null;
        // El pedido en caja NO guarda el IVA por ítem (brief_data.items solo trae
        // producto_id/cantidad/precio). Recuperamos el tipo_iva REAL de cada
        // producto para no forzar 10% al facturar (bug: productos 5%/exenta como
        // sésamo/girasol se facturaban al 10%).
        const ivaPorProducto = new Map<string, TipoIvaVenta>(
          prodList.map((prod): [string, TipoIvaVenta] => [String(prod.id), (prod.tipo_iva ?? "10%") as TipoIvaVenta])
        );
        const p = j.data.proyecto as { brief_data?: unknown; cliente_id?: string | null; metadata?: unknown };
        const brief = (p.brief_data && typeof p.brief_data === "object" && !Array.isArray(p.brief_data))
          ? (p.brief_data as Record<string, unknown>) : {};
        const meta = (p.metadata && typeof p.metadata === "object" && !Array.isArray(p.metadata))
          ? (p.metadata as Record<string, unknown>) : {};
        if (parte) {
          // Cobro por partes: sólo se bloquea si ESTA parte ya se cobró.
          const pagada = jParte?.data?.pagada as { venta_id?: string; venta_numero?: string } | null | undefined;
          if (pagada || meta.facturacion_estado === "facturado") {
            setPedidoFacturado({
              venta_id: pagada?.venta_id || (typeof meta.venta_id === "string" ? meta.venta_id : null),
              numero: pagada?.venta_numero || (typeof meta.venta_numero === "string" ? meta.venta_numero : null),
            });
          }
        } else if (meta.facturacion_estado === "facturado") {
          setPedidoFacturado({
            venta_id: typeof meta.venta_id === "string" ? meta.venta_id : null,
            numero: typeof meta.venta_numero === "string" ? meta.venta_numero : null,
          });
        }
        setPedidoNumero(
          (typeof brief.numero_control === "string" && brief.numero_control) ||
          (typeof brief.numero_presupuesto === "string" && brief.numero_presupuesto) ||
          (typeof meta.numero_presupuesto === "string" && meta.numero_presupuesto) || null
        );
        const itemsRaw = lineasParte ?? (Array.isArray(brief.items) ? (brief.items as Record<string, unknown>[]) : []);
        const lineas: LineaVenta[] = itemsRaw
          .filter((it) => it.producto_id && (Number(it.cantidad) || 0) > 0)
          .map((it) => {
            const cantidad = Number(it.cantidad) || 0;
            const precio = Number(it.precio_venta) || 0;
            // Prioriza el IVA guardado en el ítem si existiera; si no, el del
            // producto (fuente de verdad). Solo cae a 10% si no hay dato alguno.
            const ivaGuardado = it.iva_tipo ?? it.tipo_iva;
            const iva: TipoIvaVenta =
              ivaGuardado === "EXENTA" || ivaGuardado === "5%" || ivaGuardado === "10%"
                ? ivaGuardado
                : ivaPorProducto.get(String(it.producto_id)) ?? "10%";
            // IVA incluido: total de línea = precio × cantidad; IVA desglosado desde adentro.
            // En una parte de la mesa la cantidad puede ser fraccionaria: el total de
            // la línea es el que ya viene repartido, redondeado a guaraníes.
            const totalLinea = lineasParte ? Math.round(cantidad * precio) : cantidad * precio;
            const montoIva = calcIva(iva, totalLinea);
            const subtotal = totalLinea - montoIva;
            return {
              producto_id: String(it.producto_id),
              producto_nombre: typeof it.producto_nombre === "string" ? it.producto_nombre : "",
              sku: typeof it.sku === "string" ? it.sku : "",
              cantidad,
              precio_venta_original: precio,
              precio_venta: precio,
              tipo_iva: iva,
              tipo_precio: ((): TipoPrecioVenta => {
                const t = typeof it.tipo_precio === "string" ? it.tipo_precio : "";
                return t === "mayorista" || t === "distribuidor" || t === "costo" ? t as TipoPrecioVenta : "minorista";
              })(),
              subtotal,
              monto_iva: montoIva,
              total_linea: totalLinea,
            };
          });
        if (!cancelled && lineas.length) setItems(lineas);
        if (!cancelled && p.cliente_id) setClienteId(String(p.cliente_id));
      } catch { /* el aviso seguirá visible; el cajero puede cargar manualmente */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Cargar entidades bancarias (caja/banco/tarjeta/billetera) para el detalle de cobro.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/entidades-bancarias", { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (!cancelled && j?.success) setEntidades(j.data?.entidades ?? []); })
      .catch(() => { /* no bloquea la venta si falla */ });
    return () => { cancelled = true; };
  }, []);

  // Cargar clientes (buscador opcional de cliente en la venta).
  // Se recarga al montar Y cada vez que la ventana recupera el foco — así, si el
  // usuario abrió "Cargar nuevo cliente" en otra pestaña y volvió, el nuevo
  // cliente aparece en el buscador sin refrescar la página.
  const fetchClientes = useCallback(async () => {
    try {
      const r = await fetch("/api/clientes", { credentials: "include", cache: "no-store" });
      const j = await r.json();
      if (!j?.success || !Array.isArray(j.data)) return;
      const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      const lite: ClienteLite[] = (j.data as Record<string, unknown>[]).map((row) => ({
        id: String(row.id),
        label: s(row.empresa) || s(row.nombre_contacto) || s(row.nombre) || "Cliente",
        ruc: s(row.ruc) || null,
        usa_nota_remision: row.usa_nota_remision === true,
        nivel_precio: (row.nivel_precio === "mayorista" || row.nivel_precio === "distribuidor" ? row.nivel_precio : "minorista") as "minorista" | "mayorista" | "distribuidor",
      }));
      setClientes(lite);
    } catch {
      /* el buscador de cliente es opcional, no bloquea la venta */
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    void fetchClientes();
    const onFocus = () => { if (!cancelled) void fetchClientes(); };
    window.addEventListener("focus", onFocus);
    return () => { cancelled = true; window.removeEventListener("focus", onFocus); };
  }, []);

  // Al entrar, el foco va al buscador: el cajero empieza a tipear y carga, sin
  // tener que abrir ningún modal primero.
  useEffect(() => {
    const t = setTimeout(() => comboInputRef.current?.focus(), 120);
    return () => clearTimeout(t);
  }, []);

  // Catálogo de categorías para el filtro del buscador (una sola vez).
  useEffect(() => {
    let cancel = false;
    fetch("/api/inventario/categorias", { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel) return;
        const rows = ((j?.data?.categorias ?? []) as Record<string, unknown>[])
          .map((c) => ({ id: String(c.id), nombre: String(c.nombre ?? "") }))
          .filter((c) => c.nombre !== "");
        setCategorias(rows);
      })
      .catch(() => { /* el filtro es opcional, no bloquea la venta */ });
    return () => { cancel = true; };
  }, []);

  /**
   * Búsqueda en el servidor, con debounce. Con una categoría elegida lista la
   * categoría entera sin necesidad de tipear; si no, pide al menos 2 letras
   * para no traer el catálogo completo en cada tecla.
   */
  useEffect(() => {
    const q = comboQuery.trim();
    const hayCategoria = comboCategoriaId !== "";
    if (comboTimerRef.current) clearTimeout(comboTimerRef.current);
    if (q.length < 2 && !hayCategoria) {
      setComboHits([]);
      setComboBuscando(false);
      return;
    }
    setComboBuscando(true);
    comboTimerRef.current = setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        if (q) params.set("q", q);
        if (hayCategoria) params.set("categoria_id", comboCategoriaId);
        params.set("limit", hayCategoria ? String(COMBO_LIMITE_CATEGORIA) : String(COMBO_LIMITE_TEXTO));
        const res = await fetch(`/api/productos/search?${params.toString()}`, {
          credentials: "include",
          cache: "no-store",
        });
        const j = await res.json();
        if (!res.ok || !j?.success) throw new Error("search");
        setComboHits(((j?.data?.items ?? []) as ProductoPickerItem[]).map(pickerToProducto));
      } catch {
        setComboHits([]);
      } finally {
        setComboBuscando(false);
      }
    }, 220);
    return () => { if (comboTimerRef.current) clearTimeout(comboTimerRef.current); };
  }, [comboQuery, comboCategoriaId]);

  // Cerrar dropdown al hacer clic fuera
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (comboContainerRef.current && !comboContainerRef.current.contains(e.target as Node)) {
        setComboOpen(false);
      }
      if (clienteContainerRef.current && !clienteContainerRef.current.contains(e.target as Node)) {
        setClienteOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Scroll a la opción destacada en el dropdown
  useEffect(() => {
    if (comboHighlight >= 0) {
      document.getElementById(`combo-opt-${comboHighlight}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [comboHighlight]);

  // ── Cálculos ───────────────────────────────────────────────────────────────
  const tipoCambioNum = 1;

  const totalSubtotal = items.reduce((s, i) => s + i.subtotal, 0);
  const totalIva      = items.reduce((s, i) => s + i.monto_iva, 0);
  const totalGeneral  = items.reduce((s, i) => s + i.total_linea, 0);
  // Condición de venta: si es Crédito, exigir plazo de al menos 1 día.
  const plazoDiasNum = parseInt(plazoDias) || 0;
  // Crédito exige cliente seleccionado Y plazo/vencimiento (≥1 día). Genera cuenta por cobrar.
  const creditoValido = tipoVenta === "CONTADO" || (plazoDiasNum >= 1 && !!clienteId);
  // Cliente obligatorio SOLO si vamos a emitir factura electrónica (SIFEN
  // requiere receptor) o si es crédito (necesita CxC). Para "Solo ticket" a
  // consumidor final, la venta puede ir sin cliente.
  const clienteObligatorio = tipoDocumento === "factura" || tipoVenta === "CREDITO";
  const ventaValida   = items.length > 0 && creditoValido && (!clienteObligatorio || !!clienteId);

  // Cliente (opcional) — selección + filtrado del buscador.
  const clienteSel = clientes.find((c) => c.id === clienteId) ?? null;
  const clientesFiltrados = (clienteQuery.trim() === ""
    ? clientes
    : clientes.filter((c) => {
        const q = clienteQuery.toLowerCase();
        return c.label.toLowerCase().includes(q) || (c.ruc ?? "").toLowerCase().includes(q);
      })
  ).slice(0, 50);

  // Cobro: entidad seleccionada + filtrado por código/nombre.
  const entidadSel = entidades.find((e) => e.id === pagoEntidadId) ?? null;
  const entidadesFiltradas = (entidadQuery.trim() === ""
    ? entidades
    : entidades.filter((e) => {
        const q = entidadQuery.toLowerCase();
        return e.nombre.toLowerCase().includes(q) || (e.codigo ?? "").toLowerCase().includes(q);
      })
  ).slice(0, 50);

  // Vuelto (solo informativo, no se persiste)
  const montoRecibidoNum = parseFloat(montoRecibido) || 0;
  const vuelto           = montoRecibidoNum - totalGeneral;

  /**
   * Resultados del buscador. Vienen del endpoint, no de un filtrado en memoria:
   * el catálogo entero no cabe en el cliente y filtrar lo ya cargado dejaba
   * productos afuera sin avisar.
   */
  const comboResultados = comboHits;

  /**
   * Selecciona método de cobro. Efectivo no pide datos; transferencia y tarjeta
   * abren el modal de entidad. Mixto NO lo abre: primero hay que repartir el
   * monto, y el modal se ofrece después para la parte que no es efectivo.
   */
  function handleSelectMetodo(m: MetodoPago) {
    setMetodoPago(m);
    setErrorVenta(null);
    if (m === "efectivo") {
      setCobroModalOpen(false);
      // "Caja efectivo" por defecto si existe una entidad tipo caja.
      const caja = entidades.find((e) => e.tipo === "caja");
      setPagoEntidadId(caja ? caja.id : "");
      setPagoTitular("");
    } else if (m === "mixto") {
      setCobroModalOpen(false);
      /**
       * Arranca con todo en efectivo: el caso real es "me paga casi todo en
       * efectivo y el resto con tarjeta", así que el cajero toca un solo campo
       * y el efectivo se ajusta solo con "poner el resto acá".
       */
      setMixto({ efectivo: String(Math.round(totalGeneral)), transferencia: "", tarjeta: "" });
    } else {
      setEntidadQuery("");
      setCobroModalOpen(true);
    }
  }

  // ── Cobro mixto ───────────────────────────────────────────────────────────

  /** El reparto tipeado, como números. */
  const desgloseMixto: PagosDesglose = METODOS_PAGO_SIMPLES.reduce<PagosDesglose>((acc, m) => {
    const n = Number(mixto[m]);
    if (Number.isFinite(n) && n > 0) acc[m] = n;
    return acc;
  }, {});
  const mixtoSuma = totalDesglose(desgloseMixto);
  /** Lo que falta (positivo) o sobra (negativo) para llegar al total. */
  const mixtoResto = Math.round((totalGeneral - mixtoSuma) * 100) / 100;
  const mixtoError = metodoPago === "mixto" ? errorDesglose(desgloseMixto, totalGeneral) : null;
  /** Métodos del reparto que necesitan datos de entidad (todo menos efectivo). */
  const mixtoNecesitaEntidad =
    metodoPago === "mixto" && ((desgloseMixto.transferencia ?? 0) > 0 || (desgloseMixto.tarjeta ?? 0) > 0);

  /** Pone el resto que falta en el método indicado. */
  function completarMixto(m: MetodoPagoSimple) {
    const actual = Number(mixto[m]) || 0;
    const objetivo = Math.max(0, Math.round(actual + mixtoResto));
    setMixto((prev) => ({ ...prev, [m]: String(objetivo) }));
    setErrorVenta(null);
  }

  // ── Agregar productos desde el buscador ───────────────────────────────────

  /** Recalcula subtotal / IVA / total de una línea (IVA incluido, ver calcIva). */
  function recomputeLinea(l: LineaVenta): LineaVenta {
    const total_linea = l.cantidad > 0 && l.precio_venta > 0 ? l.cantidad * l.precio_venta : 0;
    const monto_iva = calcIva(l.tipo_iva, total_linea);
    return { ...l, total_linea, monto_iva, subtotal: total_linea - monto_iva };
  }

  /**
   * Agrega el producto elegido en el buscador. Si ya está en el carrito suma
   * una unidad en vez de abrir una segunda línea del mismo producto, que es lo
   * que pasaba cuando el cajero cargaba la misma cerveza dos veces.
   *
   * El nivel de precio sale del cliente de la venta; el IVA, del producto.
   */
  function agregarProductoRapido(p: Producto) {
    const nivel: TipoPrecioVenta = clienteSel?.nivel_precio ?? "minorista";
    const precio = precioPorTipo(p, nivel);
    setItems((prev) => {
      const idx = prev.findIndex((it) => it.producto_id === p.id);
      if (idx >= 0) {
        return prev.map((it, i) =>
          i === idx ? recomputeLinea({ ...it, cantidad: it.cantidad + 1 }) : it
        );
      }
      return [
        ...prev,
        recomputeLinea({
          producto_id: p.id,
          producto_nombre: p.nombre,
          sku: p.sku,
          cantidad: 1,
          precio_venta_original: precio,
          precio_venta: precio,
          tipo_iva: p.tipo_iva ?? "10%",
          tipo_precio: nivel,
          subtotal: 0,
          monto_iva: 0,
          total_linea: 0,
        }),
      ];
    });
    setComboQuery("");
    setComboOpen(false);
    setComboHighlight(-1);
    setErrorLinea(null);
    setErrorVenta(null);
    setTimeout(() => comboInputRef.current?.focus(), 0);
  }

  /** Teclado del buscador: ↑/↓ navega, Enter agrega el resaltado, Esc cierra. */
  function onComboKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setComboOpen(true);
      setComboHighlight((h) => Math.min(h + 1, comboResultados.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setComboHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const sel = comboResultados[comboHighlight] ?? comboResultados[0];
      if (sel && (sel.controla_stock === false || (sel.stock_actual ?? 0) > 0)) {
        agregarProductoRapido(sel);
      }
    } else if (e.key === "Escape") {
      setComboOpen(false);
      setComboHighlight(-1);
    }
  }

  /**
   * Cambia la cantidad de una línea ya cargada al carrito. Recalcula subtotal /
   * monto_iva / total_linea manteniendo IVA incluido. Rechaza silenciosamente
   * cantidades inválidas (0, negativas, NaN) — el input las mantiene visualmente
   * pero no dispara update hasta que el usuario tipee algo válido.
   */
  function handleCambiarCantidad(index: number, nuevaCantidad: number) {
    if (!Number.isFinite(nuevaCantidad) || nuevaCantidad <= 0) return;
    setItems((prev) =>
      prev.map((it, i) => {
        if (i !== index) return it;
        const totalLinea = nuevaCantidad * it.precio_venta;
        const montoIva = calcIva(it.tipo_iva, totalLinea);
        const subtotal = totalLinea - montoIva;
        return {
          ...it,
          cantidad: nuevaCantidad,
          subtotal,
          monto_iva: montoIva,
          total_linea: totalLinea,
        };
      })
    );
  }

  function handleEliminarLinea(index: number) {
    setItems((prev) => prev.filter((_, i) => i !== index));
  }

  /** Envía la venta. Con `permitirSinStock=true` autoriza vender aunque falte stock. */
  async function enviarVenta(permitirSinStock: boolean) {
    // Guard duro contra doble submit: si ya hay una confirmación en vuelo, cortar
    // inmediatamente. El ref se evalúa de forma síncrona (no espera al re-render de React),
    // así que un segundo click/Enter casi simultáneo no puede disparar otra venta.
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    // Cliente obligatorio si emitimos factura ERP (SIFEN necesita receptor) o si
    // es crédito (necesita CxC). "Solo ticket" en efectivo puede ir sin cliente.
    if (clienteObligatorio && !clienteId) {
      isSubmittingRef.current = false;
      const motivo =
        tipoDocumento === "factura"
          ? "Para emitir factura electrónica"
          : "Para venta a crédito";
      setErrorVenta(`${motivo} tenés que elegir un cliente. Podés cargarlo rápido desde el buscador de arriba.`);
      return;
    }
    if (cajasAbiertas.length > 1 && !cajaVentaId) {
      isSubmittingRef.current = false;
      setErrorVenta("Hay varias cajas abiertas: elegí en qué caja registrar la venta.");
      return;
    }
    if (cajaCerrada && tipoVenta !== "CREDITO") {
      isSubmittingRef.current = false;
      setErrorVenta("La caja está cerrada. Abrila desde Caja (cierres) para poder cobrar.");
      return;
    }
    // Una cuenta del salón (?pedido_id=) ya mandó sus rondas a la barra/cocina
    // con su mesa o nombre: al cobrarla no se pide mesa ni nombre otra vez.
    const errComanda = pedidoId ? null : errorComanda(comandaActiva, comanda);
    if (errComanda) {
      isSubmittingRef.current = false;
      setErrorVenta(errComanda);
      return;
    }
    setGuardando(true);
    try {
      const resultado = await saveVenta(
        {
          items,
          moneda,
          tipo_cambio:  tipoCambioNum,
          subtotal:     totalSubtotal,
          monto_iva:    totalIva,
          total:        totalGeneral,
          tipo_venta:   tipoVenta,
          plazo_dias:   tipoVenta === "CREDITO" ? plazoDiasNum : undefined,
          metodo_pago:  metodoPago,
          pagos_desglose: metodoPago === "mixto" ? desgloseMixto : null,
          cliente_id:   clienteId || null,
          genera_nota_remision: !!clienteId && generaNotaRemision,
          emitir_factura: tipoDocumento === "factura",
        },
        (pedidoId ? null : comandaParaGuardar(comandaActiva, comanda)) ?? undefined,
        {
          entidad_bancaria_id: pagoEntidadId || null,
          entidad_nombre_snapshot: entidades.find((e) => e.id === pagoEntidadId)?.nombre ?? null,
          referencia: pagoReferencia.trim() || null,
          titular:
            metodoPago === "transferencia" ||
            (metodoPago === "mixto" && (desgloseMixto.transferencia ?? 0) > 0)
              ? pagoTitular.trim() || null
              : null,
          observacion: pagoObservacion.trim() || null,
        },
        { permitirSinStock, pedidoId, cajaId: cajaVentaId, pedidoParte }
      );

      if (!resultado.success) {
        // Falta stock sin autorizar → abrir modal de confirmación con el detalle.
        // (El guard se libera en el finally para permitir confirmar sin stock.)
        if (resultado.faltantes && resultado.faltantes.length > 0) {
          setFaltantes(resultado.faltantes);
          setConfirmSinStockOpen(true);
          return;
        }
        setErrorVenta(resultado.error);
        return;
      }
      const v = resultado.venta;
      const generaNota = v.genera_nota_remision === true || !!v.nota_remision_numero;

      // Redirección directa al panel SIFEN con ?auto=1: el panel detecta ese
      // flag y auto-ejecuta el pipeline (borrador → xml → firmar → enviar)
      // apenas monta. Al aprobar SET, abre el KUDE en una pestaña nueva para
      // imprimir. Un solo click del operador dispara toda la cadena legal.
      //
      // Solo se dispara si el cajero eligió "Factura" en el toggle. Si eligió
      // "Ticket", saltamos al fallback (imprime ticket + modal post-venta).
      // La comanda se imprime SIEMPRE que se haya pedido, incluso cuando la
      // venta sigue al panel SIFEN: la cocina no espera a la factura.
      if (comandaActiva && !pedidoId) {
        try { window.open(`/api/ventas/${v.id}/ticket?mode=comanda&auto=1`, "_blank", "noopener"); } catch {}
      }

      if (tipoDocumento === "factura" && resultado.factura?.id) {
        router.push(`/facturas/${resultado.factura.id}?auto=1`);
        return;
      }

      // Fallback: si el puente falló (facturaWarning) o la venta no generó
      // factura, mantenemos el flujo previo con ticket + nota de remisión.
      const ticketUrl = `/api/ventas/${v.id}/ticket?mode=comandas&auto=1`;
      const remisionUrl = `/api/ventas/${v.id}/ticket?tipo=remision&auto=1`;
      try { window.open(ticketUrl, "_blank", "noopener"); } catch {}
      if (generaNota) { try { window.open(remisionUrl, "_blank", "noopener"); } catch {} }
      setPostVenta({
        id: v.id,
        numero: v.numero_control,
        generaNota,
        credito: tipoVenta === "CREDITO",
        facturaId: null,
        numeroFactura: null,
        facturaWarning: resultado.facturaWarning ?? null,
      });
    } finally {
      // Liberar el guard SIEMPRE: éxito, error o flujo de "confirmar sin stock".
      isSubmittingRef.current = false;
      setGuardando(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrorVenta(null);
    if (!ventaValida) return;
    /**
     * El reparto se valida acá y en la ruta con la misma función: la pantalla
     * para no dejar cobrar algo que el servidor va a rechazar, el servidor para
     * que una llamada directa a la API no descuadre el arqueo.
     */
    if (metodoPago === "mixto" && mixtoError) return setErrorVenta(mixtoError);
    await enviarVenta(false);
  }

  /**
   * Deja la pantalla lista para la venta siguiente. Se llama al cerrar el aviso
   * post-venta: el carrito no se vacía al registrar, así que quedarse acá con
   * los mismos ítems cargados habilita vender dos veces lo mismo.
   */
  /**
   * Dejar la pantalla lista para la venta SIGUIENTE.
   *
   * Lo importante es soltar el pedido: si se cobró una mesa y se sigue
   * cargando otra venta desde la misma pantalla, el `?pedido_id=` quedaba
   * pegado y la venta nueva intentaba facturar el pedido que ya se cobró. El
   * servidor la rechazaba con "Este pedido ya fue facturado" y nadie entendía
   * por qué: la venta nueva no tenía nada que ver con esa mesa.
   */
  function reiniciarVenta() {
    if (pedidoId) {
      setPedidoId(null);
      setPedidoParte(null);
      setPedidoNumero(null);
      setPedidoFacturado(null);
      setClienteId("");
      // Sacar el pedido de la dirección: si no, recargar la página lo revive.
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete("pedido_id");
        url.searchParams.delete("parte");
        window.history.replaceState(null, "", url.pathname + url.search);
      } catch {
        /* Sin History API la pantalla igual queda limpia en memoria. */
      }
    }
    setPostVenta(null);
    setItems([]);
    setErrorVenta(null);
    setErrorLinea(null);
    setFaltantes([]);
    setMontoRecibido("");
    setMetodoPago("efectivo");
    setPagoReferencia("");
    setPagoTitular("");
    setComboQuery("");
    setComboOpen(false);
    setTimeout(() => comboInputRef.current?.focus(), 0);
  }

  async function confirmarVentaSinStock() {
    setConfirmSinStockOpen(false);
    setErrorVenta(null);
    await enviarVenta(true);
  }

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-8">

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-gray-800">Nueva venta</h1>
          <p className="text-gray-600">
            Buscá el producto y se agrega solo. Al confirmar se registra la venta.
          </p>
        </div>
      </div>

      {pedidoId && pedidoFacturado && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span className="font-semibold">Esta cuenta ya se cobró</span>
          {pedidoFacturado.numero ? ` con la venta ${pedidoFacturado.numero}` : ""}. No se puede
          cobrar dos veces.{" "}
          {pedidoFacturado.venta_id && (
            <a
              href={`/api/ventas/${pedidoFacturado.venta_id}/ticket`}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold underline"
            >
              Ver el ticket
            </a>
          )}{" "}
          <Link href="/ventas" className="font-semibold underline">
            Volver a Caja
          </Link>
        </div>
      )}

      {pedidoId && !pedidoFacturado && (
        <div className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-4 py-3 text-sm text-slate-700">
          <span className="font-semibold text-[#3F8E91]">Estás facturando un pedido{pedidoNumero ? ` (${pedidoNumero})` : ""}.</span>{" "}
          {pedidoParte
            ? "Estás cobrando solo una parte de la mesa: esta venta lleva únicamente lo de esa persona. La mesa se libera cuando se cobren todas las partes. Podés elegir el método de pago de esta parte."
            : "La venta se generará al confirmar y el pedido quedará marcado como facturado. Podés ajustar items, precios y método de pago."}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-6 max-w-7xl">

        {/* ── SECCIÓN 0: Datos de la venta (cliente opcional + condición) ────── */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm p-4 sm:p-6">
          <SectionTitle>Datos de la venta</SectionTitle>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">

            {/* Cliente — obligatorio si emite factura o si es crédito; opcional para "solo ticket" en efectivo */}
            <div ref={clienteContainerRef} className="relative">
              <label className={labelClass}>
                Cliente {clienteObligatorio ? (
                  <span className="text-rose-600">*</span>
                ) : (
                  <span className="text-slate-400 font-normal">(opcional para ticket)</span>
                )}
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={clienteSel ? clienteSel.label : clienteQuery}
                  onChange={(e) => { setClienteId(""); setClienteQuery(e.target.value); setClienteOpen(true); }}
                  onFocus={() => setClienteOpen(true)}
                  placeholder="Buscar por nombre o RUC…"
                  className={`${inputClass} ${clienteSel ? "font-medium" : ""}`}
                />
                {clienteSel && (
                  <button
                    type="button"
                    onClick={() => { setClienteId(""); setClienteQuery(""); setGeneraNotaRemision(false); }}
                    className="shrink-0 rounded-lg border border-slate-200 px-3 text-xs text-slate-500 hover:bg-slate-50"
                  >
                    Quitar
                  </button>
                )}
              </div>
              {clienteOpen && !clienteSel && (
                <div className="absolute z-20 mt-1 w-full max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                  {/* Acción al TOPE del dropdown: abre el modal de "nuevo cliente rápido". */}
                  <button
                    type="button"
                    onClick={() => { setClienteOpen(false); setModalNuevoCliente(true); }}
                    className="flex w-full items-center gap-1.5 border-b border-slate-100 bg-[#4FAEB2]/[0.06] px-3 py-2 text-left text-xs font-semibold text-[#3F8E91] hover:bg-[#4FAEB2]/[0.12]"
                    title="Se abre un mini formulario acá mismo, sin cambiar de página."
                  >
                    <span className="text-base leading-none">＋</span>
                    Cargar nuevo cliente
                    {clienteQuery.trim() && <span className="ml-1 truncate text-slate-500">«{clienteQuery.trim()}»</span>}
                  </button>
                  {clientesFiltrados.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-gray-400">Sin clientes que coincidan.</p>
                  ) : (
                    clientesFiltrados.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => { setClienteId(c.id); setClienteQuery(""); setClienteOpen(false); setGeneraNotaRemision(c.usa_nota_remision); }}
                        className="block w-full text-left px-3 py-2 text-sm hover:bg-slate-50"
                      >
                        <span className="font-medium text-gray-800">{c.label}</span>
                        {c.ruc && <span className="ml-2 text-xs text-gray-400">RUC {c.ruc}</span>}
                        {c.usa_nota_remision && <span className="ml-2 text-[10px] rounded-full bg-sky-100 text-sky-700 px-1.5 py-0.5 font-semibold">Nota remisión</span>}
                      </button>
                    ))
                  )}
                </div>
              )}
              <p className="mt-1 text-[11px] text-gray-400">
                Toda venta emite factura ERP. Si el cliente no existe, cargalo con “＋ Cargar nuevo cliente”.
              </p>
              {!clienteId && clienteObligatorio && (
                <p className="mt-1 text-[11px] text-rose-600">
                  {tipoDocumento === "factura"
                    ? "Seleccioná un cliente para poder emitir la factura electrónica."
                    : "La venta a crédito requiere un cliente seleccionado."}
                </p>
              )}

              {/* Nota de remisión: solo con cliente. Si el cliente la usa, viene activada. */}
              {clienteSel && (
                <div className="mt-2 rounded-lg border border-sky-100 bg-sky-50/60 px-3 py-2">
                  {clienteSel.usa_nota_remision && (
                    <p className="mb-1.5 text-[11px] text-sky-700">
                      Este cliente usa nota de remisión. Se generará junto al ticket.
                    </p>
                  )}
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={generaNotaRemision}
                      onChange={(e) => setGeneraNotaRemision(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#0EA5E9] focus:ring-[#0EA5E9]"
                    />
                    Generar nota de remisión
                  </label>
                </div>
              )}
            </div>

            {/* Condición: Contado / Crédito */}
            <div>
              <label className={labelClass}>Condición</label>
              <SegmentedControl<TipoVenta>
                value={tipoVenta}
                options={[
                  { value: "CONTADO", label: "Contado" },
                  { value: "CREDITO", label: "Crédito" },
                ]}
                onChange={(v) => { setTipoVenta(v); if (v === "CONTADO") setPlazoDias(""); }}
              />
              {tipoVenta === "CREDITO" && (
                <div className="mt-3">
                  <label className={labelClass}>Plazo de crédito (días)</label>
                  <input
                    type="number"
                    min={1}
                    value={plazoDias}
                    onChange={(e) => setPlazoDias(e.target.value)}
                    placeholder="Ej: 30"
                    className={`${inputClass} ${plazoDiasNum < 1 ? "border-red-300 bg-red-50" : ""}`}
                  />
                  {plazoDiasNum < 1 && (
                    <p className="mt-1 text-[11px] text-red-600">Ingresá un plazo de al menos 1 día.</p>
                  )}
                  {!clienteId && (
                    <p className="mt-1 text-[11px] text-red-600">La venta a crédito requiere un cliente seleccionado.</p>
                  )}
                  <p className="mt-1 text-[11px] text-slate-500">Al confirmar se genera una cuenta por cobrar por el total.</p>
                </div>
              )}
            </div>

            {/* Documento a emitir: Ticket (solo comanda, sin SIFEN) vs Factura (puente a SIFEN) */}
            <div>
              <label className={labelClass}>Documento</label>
              <SegmentedControl<"ticket" | "factura">
                value={tipoDocumento}
                options={[
                  { value: "factura", label: "Factura electrónica" },
                  { value: "ticket", label: "Solo ticket" },
                ]}
                onChange={(v) => setTipoDocumento(v)}
              />
              {tipoDocumento === "factura" ? (
                <p className="mt-1 text-[11px] text-slate-500">
                  Al confirmar, se emite la factura FAC-XXXXXX y arranca el pipeline SIFEN (firma + envío + KUDE).
                </p>
              ) : (
                <p className="mt-1 text-[11px] text-slate-500">
                  Solo se registra la venta e imprime un ticket comanda. No genera factura ni toca SIFEN. Podés emitir la factura después desde la venta si el cliente la pide.
                </p>
              )}
            </div>

          </div>
        </div>

        {/* ── SECCIÓN 3: Carrito + totales + confirmar ─────────────────────── */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm p-4 sm:p-6">
          <div className="mb-3 flex items-center justify-between gap-2">
            <SectionTitle>Productos en esta venta</SectionTitle>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="shrink-0 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-[#0EA5E9] hover:text-[#0284C7]"
              title="Buscador avanzado: elegir cantidad, precio e IVA antes de agregar"
            >
              Buscador avanzado
            </button>
          </div>

          {/* Buscador: al elegir un producto se agrega solo y el input se limpia. */}
          <div ref={comboContainerRef} className="relative">
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-[#0EA5E9]" aria-hidden />
                <input
                  ref={comboInputRef}
                  type="text"
                  value={comboQuery}
                  onChange={(e) => { setComboQuery(e.target.value); setComboOpen(true); setComboHighlight(-1); }}
                  onFocus={() => setComboOpen(true)}
                  onKeyDown={onComboKeyDown}
                  placeholder="Buscar producto por nombre, SKU o código de barras…"
                  className="h-12 w-full rounded-xl border-2 border-[#0EA5E9]/30 bg-white pl-12 pr-4 text-base text-slate-800 outline-none transition-all focus:border-[#0EA5E9] focus:ring-4 focus:ring-[#0EA5E9]/15"
                  autoComplete="off"
                  aria-label="Buscar producto"
                />
              </div>
              <CategoriaCombo
                value={comboCategoriaId}
                options={categorias}
                onChange={(id) => { setComboCategoriaId(id); setComboOpen(true); setComboHighlight(-1); }}
              />
            </div>
            {comboOpen && (comboQuery.trim().length >= 2 || comboCategoriaId !== "") && (
              <div className="absolute left-0 right-0 top-full z-30 mt-2 max-h-[56vh] overflow-y-auto rounded-xl border-2 border-[#0EA5E9]/20 bg-white shadow-[0_16px_40px_-12px_rgba(15,23,42,0.28)]">
                {comboBuscando && comboResultados.length === 0 ? (
                  <div className="px-4 py-5 text-center text-sm text-slate-400">Buscando…</div>
                ) : comboResultados.length === 0 ? (
                  <div className="px-4 py-5 text-center text-sm text-slate-400">
                    {comboQuery.trim()
                      ? `Sin resultados para "${comboQuery.trim()}"${comboCategoriaId ? " en esa categoría" : ""}.`
                      : "No hay productos en esta categoría."}
                  </div>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {comboResultados.map((p, i) => {
                      const controla = manejaStock(p);
                      /**
                       * Un producto que maneja stock y está en cero no se puede
                       * vender: antes se dejaba agregar igual y la venta recién
                       * fallaba al confirmar, con el carrito ya armado.
                       */
                      const sinStock = controla && (p.stock_actual ?? 0) <= 0;
                      return (
                        <li key={p.id}>
                          <button
                            type="button"
                            id={`combo-opt-${i}`}
                            onMouseEnter={() => setComboHighlight(i)}
                            onClick={() => agregarProductoRapido(p)}
                            disabled={sinStock}
                            aria-disabled={sinStock}
                            title={sinStock ? `"${p.nombre}" no tiene stock disponible.` : undefined}
                            className={`flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                              sinStock
                                ? "cursor-not-allowed opacity-50"
                                : i === comboHighlight ? "bg-[#0EA5E9]/[0.08]" : "hover:bg-slate-50"
                            }`}
                          >
                            <ProductoThumb url={p.imagen_url} alt={p.nombre} />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-semibold text-slate-800">{p.nombre}</p>
                              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-slate-500">
                                <span className="truncate font-mono">{p.sku}</span>
                                <span className="shrink-0 text-slate-300">·</span>
                                <span className={`shrink-0 font-semibold ${
                                  !controla ? "text-slate-400"
                                  : sinStock ? "text-red-600"
                                  : (p.stock_actual ?? 0) < 5 ? "text-amber-600"
                                  : "text-emerald-700"
                                }`}>
                                  {!controla ? "Sin control" : sinStock ? "Sin stock" : `${p.stock_actual} ${p.unidad_medida ?? ""}`}
                                </span>
                              </div>
                            </div>
                            {/* Precio y acción apilados: en celular el precio no se
                                encima con el stock. */}
                            <div className="flex shrink-0 flex-col items-end gap-1">
                              <span className="whitespace-nowrap text-sm font-bold tabular-nums text-slate-800">
                                {formatGs(precioPorTipo(p, clienteSel?.nivel_precio ?? "minorista"))}
                              </span>
                              {sinStock ? (
                                <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-400">
                                  Sin stock
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-[#0EA5E9]/10 px-2.5 py-1 text-xs font-bold text-[#0284C7]">
                                  <Plus className="h-3.5 w-3.5" strokeWidth={2.5} aria-hidden /> Agregar
                                </span>
                              )}
                            </div>
                          </button>
                        </li>
                      );
                    })}
                    {comboCategoriaId === "" && comboResultados.length >= COMBO_LIMITE_TEXTO && (
                      <li className="px-4 py-2 text-center text-[11px] text-slate-400">
                        Mostrando los primeros {COMBO_LIMITE_TEXTO}. Refiná la búsqueda o elegí una categoría para ver más.
                      </li>
                    )}
                    {comboCategoriaId !== "" && comboResultados.length >= COMBO_LIMITE_CATEGORIA && (
                      <li className="px-4 py-2 text-center text-[11px] text-slate-400">
                        Mostrando los primeros {COMBO_LIMITE_CATEGORIA} de la categoría. Escribí para filtrar más.
                      </li>
                    )}
                  </ul>
                )}
              </div>
            )}
          </div>

          {errorLinea && (
            <p className="mt-2 text-sm text-red-600">{errorLinea}</p>
          )}

          {items.length === 0 ? (
            <div className="mt-4 py-10 text-center text-gray-400 text-sm border-2 border-dashed border-gray-200 rounded-lg">
              Buscá un producto arriba y se agrega solo a la venta.
            </div>
          ) : (
            <>
              {/* min-w fuerza scroll horizontal en mobile (9 columnas).
                  Columnas secundarias (SKU, Subtotal, IVA Gs) se ocultan
                  progresivamente: en mobile solo Producto/Cant/Precio/Total/eliminar. */}
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[760px] sm:min-w-0 text-sm text-left">
                  <thead>
                    <tr className="bg-slate-50 text-slate-600 text-sm font-semibold">
                      <th className="py-2.5 pr-3 font-medium">Producto</th>
                      <th className="hidden py-2.5 pr-3 font-medium lg:table-cell">SKU</th>
                      <th className="py-2.5 pr-3 font-medium text-right">Cant.</th>
                      <th className="py-2.5 pr-3 font-medium text-right">Precio unit.</th>
                      <th className="hidden py-2.5 pr-3 text-center font-medium lg:table-cell">IVA</th>
                      <th className="py-2.5 pr-3 font-medium text-right hidden lg:table-cell">Subtotal</th>
                      <th className="py-2.5 pr-3 font-medium text-right hidden lg:table-cell">IVA Gs.</th>
                      <th className="py-2.5 pr-3 font-medium text-right">Total</th>
                      <th className="py-2.5 font-medium"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, idx) => (
                      <tr key={idx} className="border-b border-slate-200 last:border-0 hover:bg-slate-50 transition-colors">
                        <td className="py-3 pr-3 font-medium text-gray-800">
                          <span>{item.producto_nombre}</span>
                          <span className={`ml-2 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold align-middle ${
                            item.tipo_precio === "mayorista" ? "bg-indigo-100 text-indigo-700"
                            : item.tipo_precio === "distribuidor" ? "bg-emerald-100 text-emerald-700"
                            : item.tipo_precio === "costo" ? "bg-amber-100 text-amber-700"
                            : "bg-slate-100 text-slate-600"
                          }`}>
                            {tipoPrecioLabel[item.tipo_precio ?? "minorista"]}
                          </span>
                        </td>
                        <td className="hidden py-3 pr-3 font-mono text-xs text-gray-500 lg:table-cell">
                          {item.sku}
                        </td>
                        <td className="py-3 pr-3 text-right tabular-nums">
                          <NumeroInput
                            value={item.cantidad}
                            fallback={1}
                            onChange={(n) => {
                              if (n > 0) handleCambiarCantidad(idx, n);
                            }}
                            className="w-16 rounded border border-slate-200 bg-white px-2 py-1 text-right text-sm tabular-nums text-slate-800 focus:border-[#4FAEB2] focus:outline-none focus:ring-1 focus:ring-[#4FAEB2]"
                            aria-label={`Cantidad de ${item.producto_nombre}`}
                          />
                        </td>
                        <td className="py-3 pr-3 text-right tabular-nums text-gray-600 text-xs">
                          {formatGs(item.precio_venta)}
                        </td>
                        <td className="hidden py-3 pr-3 text-center lg:table-cell">
                          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-gray-100 text-gray-600">
                            {ivaLabel[item.tipo_iva]}
                          </span>
                        </td>
                        <td className="py-3 pr-3 text-right tabular-nums text-gray-600 text-xs hidden lg:table-cell">
                          {formatGs(item.subtotal)}
                        </td>
                        <td className="py-3 pr-3 text-right tabular-nums text-gray-500 text-xs hidden lg:table-cell">
                          {item.monto_iva > 0 ? formatGs(item.monto_iva) : "—"}
                        </td>
                        <td className="py-3 pr-3 text-right tabular-nums font-semibold text-gray-800">
                          {formatGs(item.total_linea)}
                        </td>
                        <td className="py-3 text-center">
                          <button
                            type="button"
                            onClick={() => handleEliminarLinea(idx)}
                            className="inline-flex items-center justify-center min-w-[40px] min-h-[40px] text-red-400 hover:text-red-700 transition-colors rounded hover:bg-red-50"
                            title="Eliminar producto"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                              <path fillRule="evenodd" d="M8.75 1A2.75 2.75 0 0 0 6 3.75v.443c-.795.077-1.584.176-2.365.298a.75.75 0 1 0 .23 1.482l.149-.022.841 10.518A2.75 2.75 0 0 0 7.596 19h4.807a2.75 2.75 0 0 0 2.742-2.53l.841-10.52.149.023a.75.75 0 0 0 .23-1.482A41.03 41.03 0 0 0 14 4.193V3.75A2.75 2.75 0 0 0 11.25 1h-2.5ZM10 4c.84 0 1.673.025 2.5.075V3.75c0-.69-.56-1.25-1.25-1.25h-2.5c-.69 0-1.25.56-1.25 1.25v.325C8.327 4.025 9.16 4 10 4ZM8.58 7.72a.75.75 0 0 0-1.5.06l.3 7.5a.75.75 0 1 0 1.5-.06l-.3-7.5Zm4.34.06a.75.75 0 1 0-1.5-.06l-.3 7.5a.75.75 0 1 0 1.5.06l.3-7.5Z" clipRule="evenodd" />
                            </svg>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Totales + Cobro (vuelto) */}
              <div className="mt-5 flex justify-end">
                <div className="w-full space-y-3 lg:w-80">
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-sm text-gray-600">
                      <span>Subtotal</span>
                      <span className="tabular-nums font-medium">{formatGs(totalSubtotal)}</span>
                    </div>
                    <div className="flex justify-between text-sm text-gray-600">
                      <span>IVA</span>
                      <span className="tabular-nums font-medium">
                        {totalIva > 0 ? formatGs(totalIva) : "—"}
                      </span>
                    </div>
                    <div className="flex justify-between text-base font-bold text-gray-900 pt-2 border-t border-gray-200">
                      <span>TOTAL</span>
                      <span className="tabular-nums">{formatGs(totalGeneral)}</span>
                    </div>
                  </div>

                  {cajaCerrada && tipoVenta !== "CREDITO" && (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 space-y-1.5">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-800">
                        Caja cerrada
                      </p>
                      <p className="text-xs text-amber-700">
                        No se puede cobrar al contado sin una caja abierta: el dinero no entraría
                        al arqueo y el cierre del turno no cerraría.
                      </p>
                      <Link href="/caja" className="inline-block text-xs font-semibold text-amber-900 underline">
                        Abrir la caja
                      </Link>
                    </div>
                  )}

                  {cajasAbiertas.length > 1 && (
                    <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-1.5">
                      <p className="text-[11px] font-semibold text-amber-700 uppercase tracking-wider">Caja del turno</p>
                      <select
                        value={cajaVentaId ?? ""}
                        onChange={(e) => setCajaVentaId(e.target.value || null)}
                        className={inputClass}
                      >
                        <option value="">Elegí la caja…</option>
                        {cajasAbiertas.map((c) => (
                          <option key={c.id} value={c.id}>Caja {c.numero_caja}</option>
                        ))}
                      </select>
                      <p className="text-[11px] text-amber-600">Hay varias cajas abiertas: la venta se registra en la que elijas.</p>
                    </div>
                  )}

                  {tipoVenta === "CONTADO" && (
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2.5">
                      <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Cobro</p>
                      {/* Dos columnas y no cuatro: el panel es angosto y
                          "Transferencia" no entra en un cuarto de ancho, asi
                          que el texto quedaba pegado a los bordes. */}
                      <div className="grid grid-cols-2 gap-2">
                        {([
                          { v: "efectivo", Icono: Banknote },
                          { v: "transferencia", Icono: Landmark },
                          { v: "tarjeta", Icono: CreditCard },
                          { v: "mixto", Icono: Split },
                        ] as { v: MetodoPago; Icono: typeof Banknote }[]).map((m) => {
                          const activo = metodoPago === m.v;
                          return (
                            <button
                              key={m.v}
                              type="button"
                              onClick={() => handleSelectMetodo(m.v)}
                              aria-pressed={activo}
                              className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-xs transition-colors ${
                                activo
                                  ? "border-[#0EA5E9] bg-[#0EA5E9]/10 font-medium text-[#0EA5E9]"
                                  : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                              }`}
                            >
                              <m.Icono
                                className={`h-4 w-4 shrink-0 ${activo ? "text-[#0EA5E9]" : "text-slate-400"}`}
                                aria-hidden
                              />
                              {/* El nombre largo se achica antes que desbordar. */}
                              {/* El nombre sale de METODO_PAGO_LABEL para que
                                  el boton y el reparto de abajo digan igual. */}
                              <span className="min-w-0 truncate">{METODO_PAGO_LABEL[m.v]}</span>
                            </button>
                          );
                        })}
                      </div>

                      {/* Efectivo: monto recibido + vuelto, sin datos extra */}
                      {metodoPago === "efectivo" && (
                        <div className="space-y-1.5">
                          <MontoInput
                            value={montoRecibido}
                            onChange={(n) => setMontoRecibido(String(n))}
                            placeholder="Monto recibido (Gs.) — opcional"
                            className={inputClass}
                            decimals={false}
                          />
                          {montoRecibidoNum > 0 && (
                            <div className="flex justify-between text-sm">
                              <span className="text-gray-600">{vuelto >= 0 ? "Vuelto" : "Falta"}</span>
                              <span className={`font-bold tabular-nums ${vuelto >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                                {formatGs(Math.abs(vuelto))}
                              </span>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Mixto: cuánto entra por cada método. La suma tiene que
                          dar el total — de ahí sale el efectivo del arqueo. */}
                      {metodoPago === "mixto" && (
                        <div className="space-y-2">
                          {METODOS_PAGO_SIMPLES.map((m) => (
                            <div key={m} className="flex items-center gap-2">
                              <label className="w-24 shrink-0 text-xs text-slate-600" htmlFor={`mixto-${m}`}>
                                {METODO_PAGO_LABEL[m]}
                              </label>
                              <MontoInput
                                id={`mixto-${m}`}
                                value={mixto[m]}
                                onChange={(n) => {
                                  setMixto((prev) => ({ ...prev, [m]: n > 0 ? String(n) : "" }));
                                  setErrorVenta(null);
                                }}
                                placeholder="0"
                                className={`${inputClass} text-right tabular-nums`}
                                decimals={false}
                              />
                              {mixtoResto !== 0 && (
                                <button
                                  type="button"
                                  onClick={() => completarMixto(m)}
                                  title={
                                    mixtoResto > 0
                                      ? `Sumar los ${formatGs(mixtoResto)} que faltan acá`
                                      : `Descontar los ${formatGs(-mixtoResto)} que sobran de acá`
                                  }
                                  className="shrink-0 rounded-md border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-600 hover:border-[#0EA5E9] hover:text-[#0284C7]"
                                >
                                  {mixtoResto > 0 ? "El resto" : "Ajustar"}
                                </button>
                              )}
                            </div>
                          ))}

                          <div className="flex items-center justify-between border-t border-slate-200 pt-2 text-sm">
                            <span className="text-slate-600">Repartido</span>
                            <span className="font-semibold tabular-nums text-slate-800">{formatGs(mixtoSuma)}</span>
                          </div>
                          {mixtoResto !== 0 && (
                            <div className="flex items-center justify-between text-sm">
                              <span className="text-slate-600">{mixtoResto > 0 ? "Falta repartir" : "Sobra"}</span>
                              <span className="font-bold tabular-nums text-red-600">
                                {formatGs(Math.abs(mixtoResto))}
                              </span>
                            </div>
                          )}
                          {mixtoError && <p className="text-xs text-red-600">{mixtoError}</p>}

                          {mixtoNecesitaEntidad && (
                            <div className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs space-y-1">
                              <div className="flex items-center justify-between">
                                <span className="font-medium text-slate-700">Datos de la parte no efectiva</span>
                                <button
                                  type="button"
                                  onClick={() => { setEntidadQuery(""); setCobroModalOpen(true); }}
                                  className="font-medium text-sky-600 hover:underline"
                                >
                                  Editar
                                </button>
                              </div>
                              <p className="text-slate-500">
                                Entidad: <span className="text-slate-700">{entidadSel ? `${entidadSel.codigo ? entidadSel.codigo + " · " : ""}${entidadSel.nombre}` : "— sin especificar —"}</span>
                              </p>
                              {pagoReferencia.trim() && (
                                <p className="text-slate-500">Comprobante: <span className="text-slate-700">{pagoReferencia}</span></p>
                              )}
                              {pagoTitular.trim() && (
                                <p className="text-slate-500">Titular: <span className="text-slate-700">{pagoTitular}</span></p>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Transferencia / Tarjeta: resumen compacto + editar */}
                      {(metodoPago === "transferencia" || metodoPago === "tarjeta") && (
                        <div className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-slate-700">
                              {metodoPago === "transferencia" ? "Transferencia" : "Tarjeta / Débito"}
                            </span>
                            <button type="button" onClick={() => { setEntidadQuery(""); setCobroModalOpen(true); }} className="text-sky-600 font-medium hover:underline">
                              Editar
                            </button>
                          </div>
                          <p className="text-slate-500">
                            Entidad: <span className="text-slate-700">{entidadSel ? `${entidadSel.codigo ? entidadSel.codigo + " · " : ""}${entidadSel.nombre}` : "— sin especificar —"}</span>
                          </p>
                          {pagoReferencia.trim() && <p className="text-slate-500">Comprobante: <span className="text-slate-700">{pagoReferencia}</span></p>}
                          {metodoPago === "transferencia" && pagoTitular.trim() && (
                            <p className="text-slate-500">Titular: <span className="text-slate-700">{pagoTitular}</span></p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          <PanelComanda
            activa={comandaActiva}
            onActivaChange={setComandaActiva}
            datos={comanda}
            onChange={setComanda}
            inputClass={inputClass}
            labelClass={labelClass}
          />

          {/* Error confirmar */}
          {errorVenta && (
            <div className="mt-4 flex items-start gap-2 bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-700">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span className="font-medium">{errorVenta}</span>
            </div>
          )}

          {/* Acciones — stack vertical full-width en mobile (mas facil de tappear),
              fila en sm+. Confirmar en orden visual primero (primary). */}
          <div className="mt-6 flex flex-col-reverse sm:flex-row gap-3">
            <button
              type="button"
              onClick={() => router.push("/ventas")}
              className="border border-slate-200 px-6 py-3 rounded-lg text-sm hover:bg-slate-50 transition-colors min-h-[48px] w-full sm:w-auto"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={!ventaValida || guardando || pedidoFacturado !== null}
              aria-busy={guardando}
              className="bg-[#0EA5E9] hover:bg-[#0284C7] text-white px-6 py-3 rounded-lg text-sm font-medium transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed active:scale-95 min-h-[48px] w-full sm:w-auto"
            >
              {guardando ? "Guardando…" : pedidoFacturado ? "Ya cobrada" : "Confirmar venta"}
            </button>
          </div>

        </div>

      </form>

      <ProductPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onAgregar={handleAgregarDesdePicker}
        excludeIds={items.map((i) => i.producto_id)}
        moneda={moneda}
        tipoCambio={tipoCambioNum}
        ivaDefault="10%"
        tipoPrecioDefault={clienteSel?.nivel_precio ?? "minorista"}
      />

      {/* Modal de cobro (transferencia / tarjeta-débito, y la parte no efectiva
          de un cobro mixto) */}
      {cobroModalOpen && (metodoPago === "transferencia" || metodoPago === "tarjeta" || metodoPago === "mixto") && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setCobroModalOpen(false)}>
          <div className="w-full max-w-sm rounded-xl bg-white p-5 shadow-xl space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-800">
                {metodoPago === "transferencia"
                  ? "Datos de transferencia"
                  : metodoPago === "tarjeta"
                  ? "Datos de tarjeta / débito"
                  : "Datos del cobro no efectivo"}
              </h3>
              <button type="button" onClick={() => setCobroModalOpen(false)} className="text-slate-400 hover:text-slate-700" aria-label="Cerrar"><X className="h-5 w-5" aria-hidden /></button>
            </div>

            <div>
              <label className="block text-xs text-gray-600 mb-1">
                {metodoPago === "tarjeta" ? "Entidad / banco / POS" : "Entidad / banco"}
              </label>
              <input
                type="text"
                value={entidadQuery}
                onChange={(e) => setEntidadQuery(e.target.value)}
                placeholder="Buscar por código o nombre…"
                className={inputClass}
                autoFocus
              />
              <div className="mt-1 max-h-40 overflow-auto rounded-lg border border-slate-100">
                {entidadesFiltradas.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-gray-400">Sin entidades. Agregá una con el botón de abajo.</p>
                ) : (
                  entidadesFiltradas.map((en) => (
                    <button
                      key={en.id}
                      type="button"
                      onClick={() => { setPagoEntidadId(en.id); setEntidadQuery(""); }}
                      className={`block w-full text-left px-3 py-1.5 text-sm hover:bg-slate-50 ${pagoEntidadId === en.id ? "bg-sky-50" : ""}`}
                    >
                      {en.codigo && <span className="font-mono text-xs text-slate-400 mr-2">{en.codigo}</span>}
                      {en.nombre}
                    </button>
                  ))
                )}
              </div>
              {entidadSel && <p className="mt-1 text-[11px] text-emerald-600">Seleccionada: {entidadSel.nombre}</p>}
              <NuevaEntidadBancariaInline
                tipo={metodoPago === "tarjeta" ? "tarjeta" : "banco"}
                onCreada={(en) => { setEntidades((prev) => [...prev, en]); setPagoEntidadId(en.id); setEntidadQuery(""); }}
              />
            </div>

            {(metodoPago === "transferencia" ||
              (metodoPago === "mixto" && (desgloseMixto.transferencia ?? 0) > 0)) && (
              <div>
                <label className="block text-xs text-gray-600 mb-1">Titular que transfirió</label>
                <input type="text" value={pagoTitular} onChange={(e) => setPagoTitular(e.target.value)} placeholder="Nombre del titular" className={inputClass} />
              </div>
            )}

            <div>
              <label className="block text-xs text-gray-600 mb-1">N° de comprobante / referencia</label>
              <input type="text" value={pagoReferencia} onChange={(e) => setPagoReferencia(e.target.value)} placeholder="Comprobante / transacción" className={inputClass} />
            </div>

            <button type="button" onClick={() => setCobroModalOpen(false)} className="w-full rounded-lg bg-[#0EA5E9] py-2 text-sm font-medium text-white hover:bg-[#0284C7]">
              Listo
            </button>
          </div>
        </div>
      )}

      {/* Modal de confirmación: venta sin stock suficiente */}
      {confirmSinStockOpen && faltantes.length > 0 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setConfirmSinStockOpen(false)}>
          <div className="w-full max-w-lg rounded-xl bg-white p-5 shadow-xl space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" aria-hidden />
              <div>
                <h3 className="text-sm font-semibold text-slate-800">Hay productos/insumos sin stock suficiente</h3>
                <p className="text-xs text-slate-500 mt-0.5">Revisá el detalle. Podés vender igual: el stock quedará negativo y se registrará el movimiento de salida.</p>
              </div>
            </div>

            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="bg-slate-50 text-slate-600 text-xs">
                    <th className="py-2 px-3 font-medium">Producto / Insumo</th>
                    <th className="py-2 px-3 font-medium text-right">Stock actual</th>
                    <th className="py-2 px-3 font-medium text-right">Solicitado</th>
                    <th className="py-2 px-3 font-medium text-right">Faltante</th>
                  </tr>
                </thead>
                <tbody>
                  {faltantes.map((f) => (
                    <tr key={f.producto_id} className="border-t border-slate-100">
                      <td className="py-2 px-3">
                        <span className="font-medium text-slate-800">{f.nombre}</span>
                        <span className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${f.tipo === "insumo" ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-600"}`}>
                          {f.tipo === "insumo" ? "Insumo" : "Producto"}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">{f.stock_actual}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{f.solicitado}</td>
                      <td className="py-2 px-3 text-right tabular-nums font-semibold text-red-600">{f.faltante}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-end">
              <button type="button" onClick={() => setConfirmSinStockOpen(false)} className="rounded-lg border border-slate-200 px-4 py-2 text-sm hover:bg-slate-50">
                Cancelar
              </button>
              <button type="button" disabled={guardando} aria-busy={guardando} onClick={() => void confirmarVentaSinStock()} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-white hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed">
                {guardando ? "Guardando…" : "Confirmar venta de todos modos"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Panel post-venta: abrir ticket y (si aplica) nota de remisión */}
      {postVenta && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="relative w-full max-w-md rounded-xl bg-white p-6 shadow-xl space-y-4 text-center">
            {/* Sin esta X el cuadro no se podía cerrar: la única salida era
                "Ir a ventas", que saca al cajero del mostrador. */}
            <button
              type="button"
              onClick={reiniciarVenta}
              aria-label="Cerrar"
              title="Cerrar y cargar otra venta"
              className="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
            <CheckCircle2 className="h-9 w-9 text-emerald-600" aria-hidden />
            <div>
              <h3 className="text-base font-semibold text-slate-800">Venta {postVenta.numero} registrada</h3>
              {postVenta.credito && (
                <p className="mt-1 text-sm font-medium text-amber-700">Venta a crédito registrada. Cuenta por cobrar generada.</p>
              )}
              {postVenta.generaNota && (
                <p className="mt-1 text-sm text-sky-700">Esta venta genera nota de remisión.</p>
              )}
              {postVenta.numeroFactura && (
                <p className="mt-1 text-sm font-medium text-emerald-700">
                  Factura ERP <span className="font-mono">{postVenta.numeroFactura}</span> generada — lista para emitir a SIFEN.
                </p>
              )}
              {postVenta.facturaWarning && (
                <p className="mt-1 text-xs text-rose-700">{postVenta.facturaWarning}</p>
              )}
              <p className="mt-1 text-xs text-gray-400">
                Si tu navegador bloqueó las pestañas, abrí los documentos con estos botones.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2">
              {postVenta.facturaId && (
                <button
                  type="button"
                  onClick={() => router.push(`/facturas/${postVenta.facturaId}`)}
                  className="rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700"
                >
                  Emitir factura legal (SIFEN)
                </button>
              )}
              <a
                href={`/api/ventas/${postVenta.id}/ticket?mode=comandas&auto=1`}
                target="_blank"
                rel="noopener"
                className="rounded-lg bg-[#0EA5E9] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#0284C7]"
              >
                Abrir ticket
              </a>
              {postVenta.generaNota && (
                <a
                  href={`/api/ventas/${postVenta.id}/ticket?tipo=remision&auto=1`}
                  target="_blank"
                  rel="noopener"
                  className="rounded-lg border border-sky-300 bg-sky-50 px-4 py-2.5 text-sm font-medium text-sky-700 hover:bg-sky-100"
                >
                  Abrir nota de remisión
                </a>
              )}
              {/* Recibo de dinero solo para venta contado (en crédito el recibo sale al cobrar). */}
              {!postVenta.credito && (
                <button
                  type="button"
                  onClick={async () => {
                    const r = await generarYAbrirRecibo({ origen: "venta_contado", venta_id: postVenta.id });
                    if (!r.ok) setErrorVenta(r.error ?? "No se pudo generar el recibo.");
                  }}
                  className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-4 py-2.5 text-sm font-medium text-[#3F8E91] hover:bg-[#4FAEB2]/[0.16]"
                >
                  Generar recibo de dinero
                </button>
              )}
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-center pt-1">
              <button
                type="button"
                onClick={() => { setPostVenta(null); router.push("/ventas"); }}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
              >
                Ir a ventas
              </button>
              <button
                type="button"
                onClick={reiniciarVenta}
                className="rounded-lg border border-slate-300 bg-slate-800 px-4 py-2 text-sm font-medium text-white hover:bg-slate-900"
              >
                Cargar otra venta
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal chico para crear un cliente sin salir del flujo de la venta. */}
      {modalNuevoCliente && (
        <NuevoClienteRapidoModal
          nombreInicial={clienteQuery.trim() || undefined}
          onClose={() => setModalNuevoCliente(false)}
          onCreado={(c: NuevoClienteCreado) => {
            // Insertamos el nuevo cliente en la lista local y lo seleccionamos.
            setClientes((prev) => [
              ...prev,
              {
                id: c.id,
                label: c.nombre,
                ruc: c.ruc,
                usa_nota_remision: false,
                nivel_precio: "minorista",
              },
            ]);
            setClienteId(c.id);
            setClienteQuery("");
            setModalNuevoCliente(false);
            // Refresco pasivo para pescar campos derivados (empresa, nombre_facturacion, etc.).
            void fetchClientes();
          }}
        />
      )}
    </div>
  );
}
