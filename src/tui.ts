import React, { useState } from "react";
import { render, Text, useApp, useInput } from "ink";
import { resolve } from "node:path";
import { buildFromDir } from "./catalog.ts";
import { INSTALLED_TARGETS, install, uninstall, status, support, type Options, type Target, type Scope } from "./native.ts";
import type { Catalog, Package, SourceResult } from "./schemas/catalog.ts";

export const targets = (["claude-code", "codex", "opencode", "pi", "gemini", "agy"] as const).map((id) => ({ id, available: (INSTALLED_TARGETS as readonly string[]).includes(id) }));
type Entry = { source: SourceResult; pkg: Package };
type Operations = { install: typeof install; uninstall: typeof uninstall; status: typeof status; support: typeof support };
export const nativeOperations: Operations = { install, uninstall, status, support };
type Screen = "catalog" | "versions" | "installed" | "form";

export class TuiController {
  screen: Screen = "catalog";
  cursor = 0;
  selected = 0;
  version = 0;
  target = 0;
  scope: Scope = "user";
  project: string;
  field = 0;
  editing = false;
  message = "";
  grid: string[] = [];
  entries: Entry[];
  groups: Entry[][];
  dir: string;
  ops: Operations;
  constructor(dir: string, catalog: Catalog, ops: Operations = nativeOperations, project = process.cwd()) {
    this.dir = dir; this.ops = ops; this.project = project;
    this.entries = catalog.sources.flatMap(source => source.packages.map(pkg => ({ source, pkg })));
    const groups = new Map<string, Entry[]>();
    for (const entry of this.entries) { const key = `${entry.source.id}/${entry.pkg.name}`; groups.set(key, [...(groups.get(key) ?? []), entry]); }
    this.groups = [...groups.values()];
    if (!catalog.ok) this.message = "Catalog has errors; native installation may be refused.";
  }
  get versions(): Entry[] { return this.groups[this.selected] ?? []; }
  get entry(): Entry | undefined { return this.versions[this.version]; }
  options(target = targets[this.target]!.id, scope = this.scope): Options {
    const entry = this.entry;
    if (!entry) throw new Error("Select a package first");
    if (!(INSTALLED_TARGETS as readonly string[]).includes(target)) throw new Error(`${target} is not supported yet`);
    if (scope === "project" && !this.project.trim()) throw new Error("Project path is required");
    return { dir: this.dir, source: entry.source.id, name: entry.pkg.name, ref: entry.source.ref, target: target as Target, scope, project: resolve(this.project) };
  }
  refresh(): void {
    this.grid = targets.flatMap(t => (["user", "project"] as const).map(scope => {
      if (!t.available) return `${t.id} / ${scope}: unsupported`;
      try { const s = this.ops.status(this.options(t.id, scope)); return `${t.id} / ${scope}: ${s.receipts.length ? s.receipts.map(r => `${r.version} (${r.active ? "active" : "drift"})`).join(", ") : "not installed"}`; }
      catch (e) { return `${t.id} / ${scope}: error: ${(e as Error).message}`; }
    }));
  }
  act(action: "install" | "uninstall"): void {
    this.message = "";
    try {
      const options = this.options();
      if (action === "install") {
        const capability = this.ops.support(this.entry!.source, this.entry!.pkg, options.target);
        if (!capability.supported) throw new Error(capability.reason ?? "unsupported package/target combination");
      } else {
        const receipts = this.ops.status(options).receipts;
        if (receipts.length !== 1) throw new Error(receipts.length ? "Multiple installations match; inspect status before removing one" : "No installation exists at the selected target and scope");
        const installed = receipts[0]!;
        if (installed.commit !== this.entry!.source.commit) throw new Error(`Installed version ${installed.version} differs from selected ref ${options.ref}; select its installed ref before uninstalling`);
      }
      const result = this.ops[action](options);
      const receipt = "receipt" in result ? result.receipt : result.removed;
      this.message = `${action} succeeded: ${receipt.name}@${receipt.version} for ${options.target} (${options.scope}${options.scope === "project" ? `: ${options.project}` : ""})`;
      if ("dropped" in result && result.dropped.length) this.message += `\nUnavailable components: ${result.dropped.join(", ")}`;
    }
    catch (e) { this.message = `Error: ${(e as Error).message}`; }
  }
  back(): void {
    this.message = "";
    if (this.editing) { this.editing = false; return; }
    if (this.screen === "form" || this.screen === "installed") { this.screen = "versions"; this.cursor = this.version; }
    else if (this.screen === "versions") { this.screen = "catalog"; this.cursor = this.selected; }
  }
  key(input: string, key: { upArrow?: boolean; downArrow?: boolean; leftArrow?: boolean; rightArrow?: boolean; return?: boolean; escape?: boolean; backspace?: boolean; delete?: boolean }): void {
    if (key.escape || (!this.editing && input === "b")) { this.back(); return; }
    if (this.editing) {
      if (key.return) this.editing = false;
      else if (key.backspace || key.delete) { this.project = this.project.slice(0, -1); this.message = ""; }
      else if (input && !/[\x00-\x1f]/.test(input)) { this.project += input; this.message = ""; }
      return;
    }
    if (this.screen === "catalog" || this.screen === "versions") {
      const length = this.screen === "catalog" ? this.groups.length : this.versions.length;
      if (key.upArrow) this.cursor = Math.max(0, this.cursor - 1);
      if (key.downArrow) this.cursor = Math.min(Math.max(0, length - 1), this.cursor + 1);
      if (key.return && length) { if (this.screen === "catalog") { this.selected = this.cursor; this.version = 0; this.cursor = 0; this.screen = "versions"; } else { this.version = this.cursor; this.screen = "form"; } }
      if (this.screen === "versions" && input === "i") { this.version = this.cursor; this.refresh(); this.screen = "installed"; }
      return;
    }
    if (this.screen === "installed") { if (input === "r") this.refresh(); if (input === "f") this.screen = "form"; return; }
    if (key.upArrow) this.field = Math.max(0, this.field - 1);
    if (key.downArrow) this.field = Math.min(5, this.field + 1);
    const delta = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
    if (delta && this.field === 0 && this.versions.length) { this.version = (this.version + delta + this.versions.length) % this.versions.length; this.message = ""; }
    if (delta && this.field === 1) { this.target = (this.target + delta + targets.length) % targets.length; this.message = ""; }
    if (delta && this.field === 2) { this.scope = this.scope === "user" ? "project" : "user"; this.message = ""; }
    if (key.return) { if (this.field === 3) { this.editing = true; this.message = ""; } if (this.field === 4) this.act("install"); if (this.field === 5) this.act("uninstall"); }
  }
  lines(): string[] {
    const marker = (n: number) => n === this.cursor ? "> " : "  ";
    if (this.screen === "catalog") return ["Catalog", ...this.groups.map((g, i) => `${marker(i)}${g[0]!.source.id}/${g[0]!.pkg.name} (${g.length} refs)`), ...(this.groups.length ? [] : ["No packages found."]), "↑/↓ select · Enter versions · q quit"];
    if (this.screen === "versions") return [`Package: ${this.entry?.source.id}/${this.entry?.pkg.name}`, ...this.versions.map((e, i) => `${marker(i)}${e.source.ref}  ${e.pkg.version ?? e.pkg.builtVersion}  ${e.source.commit}`), "↑/↓ select · Enter install form · i installed grid · b back · q quit"];
    if (this.screen === "installed") return ["Installed target / scope", ...this.grid, "r refresh · f install form · b back · q quit"];
    const e = this.entry; let capability = "";
    if (e && targets[this.target]!.available) { try { const s = this.ops.support(e.source, e.pkg, targets[this.target]!.id as Target); capability = s.supported ? `supported${s.dropped.length ? `; dropped: ${s.dropped.join(", ")}` : ""}` : `unsupported: ${s.reason}`; } catch (err) { capability = `error: ${(err as Error).message}`; } } else capability = "unsupported";
    const rows = [`Ref: ${e?.source.ref} (${e?.source.commit})`, `Target: ${targets[this.target]!.id} — ${capability}`, `Scope: ${this.scope}`, `Project: ${this.project}${this.editing ? " [editing; Enter to finish]" : ""}`, "Install / change version", "Uninstall"];
    return [`Install form: ${e?.source.id}/${e?.pkg.name}`, ...rows.map((r, i) => `${i === this.field ? "> " : "  "}${r}`), "↑/↓ field · ←/→ change · Enter select/action · Esc/b back · q quit", ...(this.message ? [this.message] : [])];
  }
}

function App({ controller }: { controller: TuiController }): React.ReactElement {
  const [, update] = useState(0); const { exit } = useApp();
  useInput((input, key) => { if (input === "q" && !controller.editing) { exit(); return; } controller.key(input, key); update(n => n + 1); });
  return React.createElement(Text, null, controller.lines().join("\n"));
}
export function startTui(dir: string): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("tui requires an interactive terminal");
  const controller = new TuiController(dir, buildFromDir(dir));
  render(React.createElement(App, { controller }));
}
