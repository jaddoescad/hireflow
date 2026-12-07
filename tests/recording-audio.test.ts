import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { NextResponse } from "next/server";
import { z } from "zod";
import { failure } from "../src/lib/http";
import { firefliesQuery } from "../src/lib/fireflies-api";

const companyA = "11111111-1111-4111-8111-111111111111";
const companyB = "22222222-2222-4222-8222-222222222222";
const recordingName = "fireflies:synthetic-visit";
const audioUrl = "https://media.example.com/interview.mp3?signature=synthetic-private-link";

// Exercise the real access helper, provider integration, and route together with synthetic data.
function loadSource(path: string, dependencies: Record<string, unknown>, globals = {}) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, URL, Response, AbortSignal, Error, ...globals,
    require: (name: string) => {
      if (name === "server-only") return {};
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

function fixture(options: {
  signedIn?: boolean; enabled?: boolean; memberCompany?: string; missing?: boolean;
  legacy?: boolean; disconnected?: boolean; audioUrl?: string | null; providerFailure?: boolean;
  media?: () => Response | Promise<Response>;
} = {}) {
  const calls: string[] = [];
  const db = { from(table: string) {
    const filters: Record<string, unknown> = {};
    return {
      select() { return this; },
      eq(key: string, value: unknown) { filters[key] = value; return this; },
      async maybeSingle() {
        calls.push(table);
        if (table === "hf_members") return { data: filters.company_id === (options.memberCompany || companyA) && filters.user_id === "synthetic-member"
          ? { enabled: options.enabled !== false, role: "member" } : null, error: null };
        if (table === "hf_fireflies_connections") {
          assert.equal(filters.company_id, options.memberCompany || companyA);
          return { data: options.disconnected ? null : { credentials: "synthetic-ciphertext" }, error: null };
        }
        assert.equal(table, "hf_interview_recordings");
        return { data: !options.missing && filters.company_id === (options.memberCompany || companyA) && filters.name === recordingName
          ? { fireflies_id: options.legacy ? null : `synthetic-${filters.company_id}` } : null, error: null };
      },
    };
  }, auth: { async getUser() { return { data: { user: options.signedIn === false ? null : { id: "synthetic-member" } } }; } } };
  const google = loadSource("../src/lib/google.ts", {
    "google-auth-library": {}, "./supabase/server": { sessionDb: async () => db }, "./gmail-crypto": {},
  });
  const provider = loadSource("../src/lib/fireflies.ts", {
    "./supabase/server": { adminDb: () => db },
    "./gmail-crypto": { openGmail: () => "synthetic-api-key" },
    "./recorder-presence": {},
    "./fireflies-api": { firefliesQuery: (key: string, query: string, variables: Record<string, unknown>) =>
      firefliesQuery(key, query, variables, async (url, init) => {
        calls.push("provider");
        assert.equal(url, "https://api.fireflies.ai/graphql");
        assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer synthetic-api-key");
        assert.equal(variables.id, `synthetic-${options.memberCompany || companyA}`);
        if (options.providerFailure) return Response.json({ errors: [{ message: "synthetic-private-provider-error" }] });
        const field = query.includes("audio_url") ? "audio_url" : "video_url";
        return Response.json({ data: { transcript: { [field]: field === "audio_url"
          ? options.audioUrl === undefined ? audioUrl : options.audioUrl
          : "https://media.example.com/video.mp4" } } });
      }),
    },
  });
  const route = loadSource("../src/app/api/recordings/audio/route.ts", {
    "next/server": { NextResponse }, zod: { z }, "@/lib/google": google,
    "@/lib/fireflies": provider, "@/lib/http": { failure },
  }, { fetch: async (url: URL, init: RequestInit) => {
    calls.push("media");
    assert.equal(url.href, audioUrl);
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers, undefined, "Provider credentials and session cookies must not reach the media host");
    return options.media ? options.media() : new Response("ID3synthetic-mp3", { headers: { "Content-Type": "audio/mpeg" } });
  } });
  return {
    calls, provider,
    run: (company = options.memberCompany || companyA, name = recordingName, extra = "") => route.GET(
      new Request(`https://hireflow.example/api/recordings/audio?${new URLSearchParams({ company, name })}${extra}`),
    ) as Promise<Response>,
  };
}

test("enabled members download an MP3 without exposing a provider link or credentials", async () => {
  const app = fixture();
  const response = await app.run(companyA, recordingName, "&fireflies_id=another-company-id&url=https://untrusted.example");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(response.headers.get("Content-Disposition"), 'attachment; filename="interview.mp3"');
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Location"), null);
  assert.equal(await response.text(), "ID3synthetic-mp3");
  assert.deepEqual(app.calls, ["hf_members", "hf_interview_recordings", "hf_fireflies_connections", "provider", "media"]);
});

test("signed-out, disabled, and foreign company members cannot request provider media", async () => {
  for (const options of [{ signedIn: false }, { enabled: false }, { memberCompany: companyB }]) {
    const app = fixture(options);
    const response = await app.run(companyA);
    assert.equal(response.ok, false);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.ok(!app.calls.includes("hf_interview_recordings"));
    assert.ok(!app.calls.includes("provider"));
    assert.ok(!app.calls.includes("media"));
  }
});

test("the same recording name resolves through the current company membership", async () => {
  for (const memberCompany of [companyA, companyB]) {
    const response = await fixture({ memberCompany }).run();
    assert.equal(response.status, 200);
    await response.body?.cancel();
  }
});

test("missing, legacy, and guessed recordings never request Fireflies or storage", async () => {
  for (const options of [{ missing: true }, { legacy: true }]) {
    const app = fixture(options);
    assert.equal((await app.run()).status, 404);
    assert.ok(!app.calls.includes("hf_fireflies_connections"));
  }
  const app = fixture();
  assert.equal((await app.run(companyA, "another-company-recording")).status, 404);
  assert.ok(!app.calls.includes("provider"));
});

test("invalid company IDs and oversized recording names fail before authorization or media lookup", async () => {
  const app = fixture();
  assert.equal((await app.run("invalid-company")).status, 400);
  assert.equal((await app.run(companyA, "x".repeat(301))).status, 400);
  assert.deepEqual(app.calls, []);
});

test("expired provider access and unavailable audio return actionable private errors", async () => {
  for (const options of [{ disconnected: true }, { audioUrl: null }, { providerFailure: true }]) {
    const app = fixture(options);
    const response = await app.run();
    assert.equal(response.ok, false);
    const error = await response.text();
    assert.match(error, /Fireflies/);
    assert.doesNotMatch(error, /synthetic-api-key|synthetic-ciphertext|synthetic-private/);
    assert.ok(!app.calls.includes("media"));
  }
});

test("media failures and HTML error pages cannot be downloaded as an MP3", async () => {
  for (const media of [
    () => new Response("synthetic-private-link", { status: 403 }),
    () => new Response("<html>Sign in</html>", { headers: { "Content-Type": "text/html" } }),
    () => new Response(null, { status: 204 }),
    () => { throw new Error("synthetic-private-link"); },
  ]) {
    const response = await fixture({ media }).run();
    assert.equal(response.ok, false);
    assert.match(response.headers.get("Content-Type")!, /application\/json/);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.doesNotMatch(await response.text(), /synthetic-private/);
  }
});

test("unsafe provider URLs are rejected before fetching", async () => {
  for (const url of ["http://media.example.com/file.mp3", "https://user:password@media.example.com/file.mp3"]) {
    const app = fixture({ audioUrl: url });
    assert.equal((await app.run()).ok, false);
    assert.ok(!app.calls.includes("media"));
  }
});

test("long interviews stream without waiting for the full file on the server", async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
  const response = await fixture({ media: () => new Response(stream, { headers: { "Content-Type": "application/octet-stream" } }) }).run();
  assert.equal(response.status, 200);
  source.enqueue(new TextEncoder().encode("ID3synthetic-first-chunk"));
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "ID3synthetic-first-chunk");
  source.close();
  assert.equal((await reader.read()).done, true);
});

test("existing video playback and audio-only Fireflies recordings remain supported", async () => {
  const app = fixture();
  assert.equal(await app.provider.firefliesPlayback(companyA, `synthetic-${companyA}`), "https://media.example.com/video.mp4");
  assert.equal(await app.provider.firefliesPlayback(companyA, `synthetic-${companyA}`, "audio"), audioUrl);
});
