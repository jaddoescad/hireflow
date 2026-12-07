import { NextResponse } from "next/server";
import { z } from "zod";
import { companyMember } from "@/lib/google";
import { firefliesPlayback } from "@/lib/fireflies";
import { failure } from "@/lib/http";

const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const company = z.uuid().parse(params.get("company"));
    const name = z.string().min(1).max(300).parse(params.get("name"));
    const { db } = await companyMember(company);
    const { data, error } = await db.from("hf_interview_recordings").select("fireflies_id")
      .eq("company_id", company).eq("name", name).maybeSingle();
    if (error || !data) return NextResponse.json({ error: "Recording unavailable." }, { status: 404, headers: privateHeaders });
    if (!data.fireflies_id) return NextResponse.json({ error: "Audio downloads are available for Fireflies recordings only." }, { status: 404, headers: privateHeaders });

    // Resolve the provider ID from the authorized company record, never from the request.
    const url = new URL(await firefliesPlayback(company, data.fireflies_id, "audio"));
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Audio download unavailable.");
    let audio: Response;
    try {
      // Stream the MP3 instead of loading a full interview into server memory.
      audio = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(120000)]),
      });
    } catch { throw new Error("Could not download audio. Try again."); }
    const type = audio.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!audio.ok || !audio.body || !["audio/mpeg", "audio/mp3", "application/octet-stream", "binary/octet-stream"].includes(type || "")) {
      await audio.body?.cancel();
      throw new Error("Could not download audio. Check the recording in Fireflies and try again.");
    }
    return new Response(audio.body, { headers: {
      ...privateHeaders,
      "Content-Type": "audio/mpeg",
      "Content-Disposition": 'attachment; filename="interview.mp3"',
    } });
  } catch (e) {
    const response = failure(e);
    for (const [key, value] of Object.entries(privateHeaders)) response.headers.set(key, value);
    return response;
  }
}
