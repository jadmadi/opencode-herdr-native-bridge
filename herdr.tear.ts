// The Herdr bridge reports working, blocked, and idle state for the selected
// root session, including blockers on child sessions.
import { mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(value: T): T => value },
}));
const { setup } = await import("./tui.ts");

type Session = "root" | "child";
type Act =
  | { op: "start" }
  | { op: "succeed" }
  | { op: "fail" }
  | { op: "ask"; kind: "permission" | "form"; session: Session; id: string }
  | { op: "reply"; kind: "permission" | "form"; session: Session; id: string };
type Reply = { ok: boolean };
interface Snap { last?: string; sessionReports: number; released: boolean }
interface State { base: "idle" | "working" | "blocked"; blockers: string[] }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const herdrHost = host<{ stop?: () => void; root: string; socket: string; server: net.Server; messages: any[] }, Act, Reply, Snap>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "tear-herdr-"));
    const socket = join(root, "herdr.sock");
    const messages: any[] = [];
    const server = net.createServer((conn) => {
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let index = buf.indexOf("\n");
        while (index !== -1) {
          const line = buf.slice(0, index).trim();
          buf = buf.slice(index + 1);
          if (line) messages.push(JSON.parse(line));
          conn.write('{"ok":true}\n');
          index = buf.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));

    const sessions = new Map<string, any>([
      ["root", { id: "root" }],
      ["child", { id: "child", parentID: "root" }],
    ]);
    const permissions = new Map<string, Array<{ id: string }>>([
      ["root", []],
      ["child", []],
    ]);
    const forms = new Map<string, Array<{ id: string }>>([
      ["root", []],
      ["child", []],
    ]);
    let listener: ((event: { details: any }) => void) | undefined;
    const api: any = {
      ui: { router: { current: () => ({ type: "session", sessionID: "root" }) } },
      data: {
        listen(cb: (event: { details: any }) => void) {
          listener = cb;
          return () => (listener = undefined);
        },
        session: {
          get: (id: string) => sessions.get(id),
          family: () => [],
          status: (id: string) => (id === "root" ? "idle" : "running"),
          permission: { list: (id: string) => permissions.get(id) ?? [] },
          form: { list: (id: string) => forms.get(id) ?? [] },
        },
      },
    };
    (globalThis as any).__herdrNativeBridgeActive = false;
    (globalThis as any).__herdrNativeBridgeWatcher = false;
    const stop = setup(api, {
      watchExit: false,
      pollIntervalMs: 1_000_000,
      readEnv: () => ({ HERDR_ENV: "1", HERDR_SOCKET_PATH: socket, HERDR_PANE_ID: "p", HERDR_AGENT: "a" }),
    });
    const app: any = { stop, root, socket, server, messages, api, permissions, forms, emit: (event: any) => listener?.({ details: event }) };
    for (let i = 0; i < 40 && messages.length < 2; i += 1) await sleep(2);
    return app;
  },
  async act(app, action) {
    if (action.op === "start") app.emit({ type: "session.execution.started", data: { sessionID: "root" } });
    else if (action.op === "succeed") app.emit({ type: "session.execution.succeeded", data: { sessionID: "root" } });
    else if (action.op === "fail") app.emit({ type: "session.execution.failed", data: { sessionID: "root" } });
    else if (action.op === "ask") {
      const list = action.kind === "permission" ? app.permissions : app.forms;
      list.set(action.session, [...(list.get(action.session) ?? []), { id: action.id }]);
      if (action.kind === "permission") app.emit({ type: "permission.asked", data: { id: action.id, sessionID: action.session } });
      else app.emit({ type: "form.created", data: { form: { id: action.id, sessionID: action.session } } });
    } else {
      const list = action.kind === "permission" ? app.permissions : app.forms;
      list.set(action.session, (list.get(action.session) ?? []).filter((item: any) => item.id !== action.id));
      if (action.kind === "permission") app.emit({ type: "permission.replied", data: { requestID: action.id, sessionID: action.session } });
      else app.emit({ type: "form.replied", data: { id: action.id, sessionID: action.session } });
    }
    return { ok: true };
  },
  async settle() {
    await sleep(12);
  },
  observe(app) {
    const agent = app.messages.filter((m: any) => m.method === "pane.report_agent");
    return {
      last: agent[agent.length - 1]?.params.state,
      sessionReports: app.messages.filter((m: any) => m.method === "pane.report_agent_session").length,
      released: app.messages.some((m: any) => m.method === "pane.release_agent"),
    };
  },
  async close(app) {
    app.stop?.();
    await sleep(15);
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    rmSync(app.root, { recursive: true, force: true });
  },
});

export default test<Act, State, { herdr: typeof herdrHost }>({
  id: "herdr-bridge-state",
  description: "root state and child blockers drive reports",
  maxSteps: 10,
  hosts: { herdr: herdrHost },
  state: () => ({ base: "idle", blockers: [] }),
  choices() {
    return [
      choice<Act>({ op: "start" }, 2),
      choice<Act>({ op: "succeed" }, 2),
      choice<Act>({ op: "fail" }),
      choice<Act>({ op: "ask", kind: "permission", session: "root", id: "p1" }, 2),
      choice<Act>({ op: "ask", kind: "permission", session: "child", id: "p2" }),
      choice<Act>({ op: "reply", kind: "permission", session: "root", id: "p1" }, 2),
      choice<Act>({ op: "reply", kind: "permission", session: "child", id: "p2" }),
      choice<Act>({ op: "ask", kind: "form", session: "root", id: "f1" }),
      choice<Act>({ op: "reply", kind: "form", session: "root", id: "f1" }),
    ];
  },
  act(w, a) {
    if (a.op === "start") w.state.base = "working";
    else if (a.op === "succeed") w.state.base = "idle";
    else if (a.op === "fail") w.state.base = "blocked";
    else {
      const key = `${a.kind}:${a.id}`;
      if (a.op === "ask") {
        if (!w.state.blockers.includes(key)) w.state.blockers.push(key);
      } else {
        w.state.blockers = w.state.blockers.filter((item) => item !== key);
      }
    }
    w.hosts.herdr.send(a);
  },
  reply(_w, _sent, reply) {
    assert((reply as Reply).ok, "herdr-action-ok");
  },
  check(w) {
    const expected = w.state.blockers.length > 0 ? "blocked" : w.state.base;
    assert(w.snapshots.herdr.sessionReports >= 1, "session-reported", JSON.stringify(w.snapshots.herdr));
    assert(
      w.snapshots.herdr.last === expected,
      "reported-state",
      `expected ${expected}, last reported ${w.snapshots.herdr.last}`,
    );
  },
});
