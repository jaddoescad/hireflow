import { NextResponse } from "next/server";
import { sessionDb, adminDb } from "@/lib/supabase/server";
import { googleAvailable } from "@/lib/google";
import { failure } from "@/lib/http";
import { z } from "zod";
import { allCandidates } from "@/lib/candidates";
import type { CandidateVideo } from "@/lib/types";
export async function GET(request: Request) {
  try {
    const db = await sessionDb();
    const {
      data: { user },
      error,
    } = await db.auth.getUser();
    if (error || !user) return failure(new Error("Sign in to continue."), 401);
    const companies = await db
      .from("hf_companies")
      .select("*")
      .order("created_at");
    if (companies.error) throw companies.error;
    const cid = new URL(request.url).searchParams.get("company");
    const base = {
      companies: companies.data,
      user: { id: user.id, email: user.email },
      company: null,
      membership: null,
      members: [],
      stages: [],
      score_categories: [],
      candidates: [],
      activities: [],
      outreach: {},
      videos: [],
      invitations: [],
      integration: null,
    };
    if (!cid)
      return NextResponse.json(base, {
        headers: { "Cache-Control": "no-store" },
      });
    if (!z.uuid().safeParse(cid).success)
      return failure(new Error("Invalid company"), 400);
    const company = companies.data.find((c) => c.id === cid);
    if (!company) return failure(new Error("Company access denied."), 403);
    const results = await Promise.all([
      db.from("hf_members").select("*").eq("company_id", cid),
      db.from("hf_stages").select("*").eq("company_id", cid).order("position"),
      allCandidates(db, cid),
      db
        .from("hf_activities")
        .select("*")
        .eq("company_id", cid)
        .order("occurred_at", { ascending: false })
        .limit(1000),
      db
        .from("hf_score_categories")
        .select("*")
        .eq("company_id", cid)
        .is("archived_at", null)
        .order("position")
        .order("id"),
    ]);
    for (const result of results) if (result.error) throw result.error;
    const [members, stages, candidates, activities, score_categories] =
      results.map((r) => r.data!);
    const membership = members.find((m) => m.user_id === user.id && m.enabled);
    if (!membership) return failure(new Error("Company access denied."), 403);
    // Board cards: contact counts per candidate and each candidate's latest interview video.
    const [outreach, recordings] = await Promise.all([
      db.rpc("hf_candidate_outreach", { cid }),
      db
        .from("hf_interview_recordings")
        .select(
          "name,fireflies_id,starts_at,ends_at,interview:hf_interviews!inner(title,candidate_id)",
        )
        .eq("company_id", cid)
        .or(
          "storage_key.not.is.null,and(fireflies_id.not.is.null,has_video.is.true)",
        )
        .order("starts_at", { ascending: false, nullsFirst: false })
        .limit(1000)
        .overrideTypes<CandidateVideo[], { merge: false }>(),
    ]);
    if (outreach.error) throw outreach.error;
    if (recordings.error) throw recordings.error;
    const videos = new Map<string, CandidateVideo>();
    for (const v of recordings.data)
      if (!videos.has(v.interview.candidate_id))
        videos.set(v.interview.candidate_id, v);
    let invitations: unknown[] = [];
    let integration = null;
    if (membership.role === "admin") {
      const admin = adminDb();
      const [inv, settings, google, gmail, fireflies] = await Promise.all([
        admin
          .from("hf_invitations")
          .select("id,email,role,expires_at,accepted_at,revoked_at,created_at")
          .eq("company_id", cid)
          .order("created_at", { ascending: false }),
        admin
          .from("hf_integrations")
          .select("*")
          .eq("company_id", cid)
          .single(),
        admin
          .from("hf_google_connections")
          .select("account,credentials")
          .eq("company_id", cid)
          .maybeSingle(),
        admin
          .from("hf_gmail_connections")
          .select("synced_at,last_error")
          .eq("company_id", cid)
          .maybeSingle(),
        admin.from("hf_fireflies_connections").select("account").eq("company_id", cid).maybeSingle(),
      ]);
      if (inv.error) throw inv.error;
      if (settings.error) throw settings.error;
      if (google.error) throw google.error;
      if (gmail.error) throw gmail.error;
      if (fireflies.error) throw fireflies.error;
      invitations = inv.data;
      const s = settings.data;
      integration = {
        fireflies_connected: !!fireflies.data,
        fireflies_account: fireflies.data?.account || null,
        google_available: googleAvailable(),
        google_connected: !!google.data?.credentials,
        google_account: google.data?.credentials ? google.data.account : null,
        gmail_synced_at: gmail.data?.synced_at || null,
        gmail_error: gmail.data?.last_error || null,
                intake_configured: !!s.intake_key_hash,
        quo_configured: !!(
          s.quo_api_key &&
          s.quo_phone_id &&
          s.quo_signing_secret
        ),
        quo_phone: s.quo_phone,
        quo_phone_id: s.quo_phone_id,
        last_intake_at: s.last_intake_at,
        last_quo_at: s.last_quo_at,
      };
    }
    return NextResponse.json(
      {
        ...base,
        company,
        membership,
        members,
        stages,
        score_categories,
        candidates,
        activities,
        outreach: outreach.data,
        videos: [...videos.values()],
        invitations,
        integration,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return failure(
      error instanceof Error
        ? error
        : new Error("Could not load the workspace."),
      500,
    );
  }
}
