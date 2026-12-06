import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { exigirSucursal, respuestaSucursalNoAsignada } from "@/lib/sucursales/filtro";
import { leerMesa } from "@/lib/mesas/server/mesas-pg";
import { leerCobrosParciales, lineasDeParte, totalLineas } from "@/lib/mesas/mesas-domain";

/**
 * GET /api/mesas/[id]/parte?clave=c:Persona 1 — lo que le toca pagar a una parte
 * de la cuenta (un comensal o una parte igual). La pantalla de venta lo usa para
 * precargar SOLO esos ítems cuando Caja cobra por separado.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const { id } = await params;
    const clave = request.nextUrl.searchParams.get("clave") ?? "";
    const r = await leerMesa(ctx.supabase, ctx.auth.empresa_id, exigirSucursal(ctx.auth), id);
    if (!r) return NextResponse.json(errorResponse("Esa mesa no existe."), { status: 404 });
    const lineas = lineasDeParte(r.mesa.items, clave);
    if (!lineas) return NextResponse.json(errorResponse("Esa parte no existe en la cuenta."), { status: 404 });
    const pagada = leerCobrosParciales(r.metadata).find((c) => c.clave === clave) ?? null;
    return NextResponse.json(successResponse({ clave, lineas, total: totalLineas(lineas), pagada }));
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/mesas/[id]/parte GET]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo cargar la parte."), { status: 500 });
  }
}
