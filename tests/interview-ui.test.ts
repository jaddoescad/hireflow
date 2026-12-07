import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ReactNode } from "react";
import * as interviews from "../src/lib/interviews";
import type { Workspace } from "../src/lib/types";

const source = readFileSync(new URL("../src/components/interviews.tsx", import.meta.url), "utf8");
const session = {
  id: crypto.randomUUID(), candidate_id: crypto.randomUUID(), title: "Interview",
  starts_at: "2026-05-01T03:30:00.000Z", ends_at: "2026-05-01T04:00:00.000Z",
  timezone: "America/Toronto", interviewer_ids: [], status: "scheduled", version: 1,
  synced_version: 1, attendees: [],
};
const data = {
  company: { id: crypto.randomUUID() }, user: { id: crypto.randomUUID() },
  membership: { role: "admin", enabled: true }, members: [],
  candidates: [{ id: session.candidate_id, name: "Alex Example", email: "alex@example.com", job_title: "Example role" }],
} as unknown as Workspace;

function components(calendar: boolean, fetcher?: typeof fetch) {
  let hook = 0;
  const passthrough = ({ children }: { children: ReactNode }) => children;
  const exports: { Interviews?: (props: unknown) => ReactElement; InterviewEditor?: (props: unknown) => ReactElement } = {};
  class FixedDate extends Date {
    constructor(value?: string | number) { super(value === undefined ? "2026-05-01T03:30:00Z" : value); }
  }
  const modules: Record<string, unknown> = {
    "react/jsx-runtime": jsx,
    react: {
      useState: (initial: unknown) => {
        const value = calendar && hook === 1 ? [session] : calendar && hook === 8 ? true : typeof initial === "function" ? initial() : initial;
        hook++;
        return [value, () => {}];
      },
      useRef: () => ({ current: 0 }), useEffect: () => {}, useCallback: (callback: unknown) => callback,
    },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/interviews": interviews, "@/lib/recording-status": {},
    "./primitives": { Modal: passthrough, Field: passthrough },
    "./integrations": { GoogleResult: () => null }, "./interviews.css": {},
  };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, require: (name: string) => modules[name], Date: FixedDate, Intl, Map, URLSearchParams,
    crypto, FormData: class { get(name: string) { return ({ date: "2026-04-30", start_time: "23:30", length: "30", title: "Interview" } as Record<string, string>)[name]; } }, fetch: fetcher });
  return exports;
}

test("calendar month, day placement and editing use Eastern time at midnight on every device", async () => {
  const previous = process.env.TZ;
  try {
    for (const zone of ["America/Los_Angeles", "Africa/Algiers", "Pacific/Kiritimati"]) {
      process.env.TZ = zone;
      const calendar = components(true).Interviews!({ data, onRefresh: () => {} });
      const html = renderToStaticMarkup(calendar);
      assert.match(html, /April 2026/, zone);
      assert.match(html, /Eastern time \(EST\/EDT\)/, zone);
      // A May UTC timestamp belongs to April 30 in Eastern time.
      assert.match(html, /calendar-day  today[^]*?calendar-date">30<[^]*?Alex Example/, zone);
      assert.match(html, /interview-agenda-row[^]*?Alex Example/, zone);
      let sent: { payload: Record<string, unknown> } | undefined;
      const editor = components(false, (async (_url, init) => {
        sent = JSON.parse(init!.body as string);
        return Response.json({ id: session.id });
      }) as typeof fetch).InterviewEditor!({ data, session, onClose: () => {}, onSave: () => {} });
      const form = (editor.props as { children: ReactElement }).children;
      const formHtml = renderToStaticMarkup(editor);
      assert.match(formHtml, /name="date"[^>]*value="2026-04-30"/, zone);
      assert.match(formHtml, /name="start_time"[^>]*value="23:30"/, zone);
      await (form.props as { onSubmit: (e: unknown) => Promise<void> }).onSubmit({ preventDefault() {}, currentTarget: {} });
      assert.equal(sent?.payload.timezone, "America/Toronto", zone);
      assert.equal(sent?.payload.starts_at, session.starts_at, zone);
      assert.equal(sent?.payload.ends_at, session.ends_at, zone);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});
