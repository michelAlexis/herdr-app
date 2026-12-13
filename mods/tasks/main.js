// Project tasks: search and run the commands of the project you're in.
//
// Favorites (top, ★) come from `.herdr/tasks.json`, found by walking up from the
// focused terminal's folder:
//   { "tasks": [
//       { "name": "server", "cwd": "backend", "argv": ["./gradlew", "bootRun"] },
//       { "name": "client", "cwd": "frontend", "cmd": "npm start" } ] }
// `cwd` is relative to the tasks file's project root. `cmd` runs through `sh -c`.
// Defaults (below) are always offered too: the scripts of the nearest package.json,
// run with the package manager its lockfile says (bun, pnpm, yarn, else npm).
//
// Enter: start the task in a background tab, or peek at it if it already runs.
// ctrl+n / ctrl+p (or the arrows): move.  ctrl+x: stop.  ctrl+r: restart.
// ctrl+f: on a default, make it a favorite (asks for a name); with nothing
// matching, the typed text becomes the command. On a favorite, remove it
// from tasks.json.  Esc: leave.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, focused, terminals, run, theme, props, closeOverlay, readTextFile, writeTextFile, notify } from "herdr";

const LABEL = "herdr.task";
const FILE = ".herdr/tasks.json";

const dirname = (p) => (p.lastIndexOf("/") > 0 ? p.slice(0, p.lastIndexOf("/")) : "/");
const join = (a, b) => (b.startsWith("/") ? b : `${a}/${b}`.replace(/\/\.$/, ""));
const rel = (base, p) => (p === base ? "" : p.startsWith(base + "/") ? p.slice(base.length + 1) : p);

// A terminal's labels, whatever shape the core reports them in.
function labelOf(term, key) {
  const l = term.labels;
  if (!l) return null;
  if (Array.isArray(l)) {
    const hit = l.find((x) => typeof x === "string" && x.startsWith(key + "="));
    return hit ? hit.slice(key.length + 1) : null;
  }
  return l[key] ?? null;
}

async function exists(path) {
  try {
    return (await readTextFile(path, { on: null })) != null;
  } catch {
    return false;
  }
}

// The nearest folder at or above `dir` holding `file`, and its text.
async function findUp(dir, file) {
  for (;;) {
    let text = null;
    try {
      text = await readTextFile(`${dir}/${file}`, { on: null });
    } catch {}
    if (text != null) return { dir, text };
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export default class Tasks extends View {
  init(_props, cx) {
    this.start0 = focused()?.cwd ?? null;
    this.root = null; // where a new tasks file would go
    this.tasksRoot = null; // where the tasks file is, if there is one
    this.favs = [];
    this.defaults = [];
    this.loading = true;
    this.error = null;
    this.filter = "";
    this.naming = null; // { cmd, cwd, suggested } while asking a favorite's name
    this.at = 0;
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Run a task…" });
    this.input.on("change", (_e, cx) => {
      if (this.naming) return cx.notify();
      this.filter = this.input.value();
      this.at = 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      if (this.naming) this.save(cx);
      else this.activate(this.rows()[this.at], cx);
    });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    cx.spawn(async (cx) => {
      try {
        await this.load();
      } catch (err) {
        this.error = String(err?.message ?? err);
      }
      this.loading = false;
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  async load() {
    const dir = this.start0;
    if (!dir) {
      this.error = "No folder to look in: focus a terminal first.";
      return;
    }
    const tf = await findUp(dir, FILE);
    const pkg = await findUp(dir, "package.json");
    this.tasksRoot = tf?.dir ?? null;
    this.root = tf?.dir ?? pkg?.dir ?? dir;

    this.favs = [];
    if (tf) {
      const j = JSON.parse(tf.text);
      this.favs = (j.tasks ?? []).map((x) => this.normalize(tf.dir, x));
    }

    this.defaults = [];
    if (pkg) {
      let scripts = {};
      try {
        scripts = JSON.parse(pkg.text).scripts ?? {};
      } catch {}
      let runner = "npm run";
      if ((await exists(`${pkg.dir}/bun.lock`)) || (await exists(`${pkg.dir}/bun.lockb`))) runner = "bun run";
      else if (await exists(`${pkg.dir}/pnpm-lock.yaml`)) runner = "pnpm run";
      else if (await exists(`${pkg.dir}/yarn.lock`)) runner = "yarn";
      this.defaults = Object.keys(scripts)
        .map((name) => ({
          ...this.normalize(pkg.dir, { name, cmd: `${runner} ${name}`, detail: scripts[name] }),
          key: `${pkg.dir}::default:${name}`,
        }))
        // A default already saved as a favorite isn't offered twice.
        .filter((d) => !this.favs.some((f) => f.cmd === d.cmd && f.cwd === d.cwd));
    }
  }

  normalize(root, x) {
    const argv = x.argv ?? (x.cmd ? ["sh", "-c", x.cmd] : null);
    return {
      name: x.name ?? (argv ? argv.join(" ") : "?"),
      cwd: join(root, x.cwd ?? "."),
      argv,
      cmd: x.cmd ?? null,
      detail: x.detail ?? x.cmd ?? (x.argv ? x.argv.join(" ") : ""),
      key: `${root}::${x.name}`,
    };
  }

  // The live terminal started for a task, if any.
  running(task) {
    return terminals().find((t) => t.state === "live" && labelOf(t, LABEL) === task.key) ?? null;
  }

  rows() {
    const f = this.filter.toLowerCase();
    const pick = (list, fav) =>
      list
        .filter((t) => !f || `${t.name} ${t.detail}`.toLowerCase().includes(f))
        .map((task) => ({ task, fav, term: this.running(task) }));
    return [...pick(this.favs, true), ...pick(this.defaults, false)];
  }

  // Closing the dialog cancels this view's pending work, so the whole sequence
  // (optional kill, create the tab, label its terminal) is one shell command that
  // keeps running on its own.
  start(task, killAddress = "") {
    if (!task.argv) return notify({ title: "Task has no command", body: task.name, level: "error" });
    const script = [
      'if [ -n "$5" ]; then hc kill "$5" >/dev/null 2>&1; fi',
      'out=$(herdr-app do tab.new --name "$1" --folder "$2" --argv "$3" --focus false) || { echo "$out"; exit 1; }',
      't=$(printf "%s" "$out" | sed -n \'s/.*"terminal": *"\\([^"]*\\)".*/\\1/p\')',
      '[ -n "$t" ] || { echo "$out"; exit 1; }',
      'hc label "$t" "$4"',
    ].join("\n");
    return exec("sh", ["-c", script, "sh", task.name, task.cwd, JSON.stringify(task.argv), `${LABEL}=${task.key}`, killAddress]);
  }

  activate(row, cx) {
    if (!row) return;
    this.close();
    if (row.term) run("terminal.peek", { terminal: row.term.address });
    else this.start(row.task);
  }

  stop(row) {
    if (!row?.term) return;
    run("terminal.kill", { terminal: row.term.address });
  }

  restart(row, cx) {
    if (!row) return;
    this.close();
    this.start(row.task, row.term?.address ?? "");
  }

  // ctrl+f: ask a name for the selected default (or the typed command).
  askFavorite(row, cx) {
    let target = null;
    if (row?.fav) return this.unfavorite(row, cx);
    if (row) target = { cmd: row.task.cmd, cwd: row.task.cwd, suggested: row.task.name };
    else if (this.filter.trim()) target = { cmd: this.filter.trim(), cwd: this.root, suggested: "" };
    if (!target?.cmd) return;
    this.naming = target;
    this.input.set_value(target.suggested);
    this.input.focus();
  }

  // ctrl+f on a favorite: take its entry out of .herdr/tasks.json. A running
  // terminal is left alone; a package.json script goes back to the defaults.
  unfavorite(row, cx) {
    const name = row.task.name;
    cx.spawn(async (cx) => {
      try {
        const path = `${this.tasksRoot}/${FILE}`;
        const existing = await readTextFile(path, { on: null });
        const j = JSON.parse(existing);
        const i = (j.tasks ?? []).findIndex((x) => (x.name ?? (x.argv ? x.argv.join(" ") : "?")) === name);
        if (i < 0) return notify({ title: "Favorite not found in file", body: name, level: "error" });
        j.tasks.splice(i, 1);
        await writeTextFile(path, JSON.stringify(j, null, 2) + "\n", existing);
        await this.load();
      } catch (err) {
        notify({ title: "Could not remove favorite", body: String(err?.message ?? err), level: "error" });
      }
      cx.notify();
    });
  }

  cancelNaming() {
    this.naming = null;
    this.input.set_value(this.filter);
    this.input.focus();
  }

  // Add the favorite to .herdr/tasks.json (created next to the project when missing).
  save(cx) {
    const target = this.naming;
    const name = this.input.value().trim();
    if (!target || !name) return;
    if (this.favs.some((f) => f.name === name)) {
      return notify({ title: "A favorite has that name", body: name, level: "error" });
    }
    cx.spawn(async (cx) => {
      try {
        const base = this.tasksRoot ?? this.root;
        const path = `${base}/${FILE}`;
        let existing = null;
        try {
          existing = await readTextFile(path, { on: null });
        } catch {}
        const j = existing ? JSON.parse(existing) : { tasks: [] };
        j.tasks ??= [];
        const entry = { name };
        const cwd = rel(base, target.cwd);
        if (cwd) entry.cwd = cwd;
        entry.cmd = target.cmd;
        j.tasks.push(entry);
        await exec("mkdir", ["-p", `${base}/.herdr`]);
        await writeTextFile(path, JSON.stringify(j, null, 2) + "\n", existing);
        this.naming = null;
        this.filter = "";
        this.input.set_value("");
        await this.load();
        this.at = Math.max(0, this.favs.findIndex((f) => f.name === name));
      } catch (err) {
        notify({ title: "Could not save favorite", body: String(err?.message ?? err), level: "error" });
      }
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const rows = this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));

    const move = (d) => {
      if (rows.length) this.at = (this.at + d + rows.length) % rows.length;
    };

    const rowEl = (r, i) => {
      const on = i === this.at;
      return h_flex()
        .id(`task-${i}`)
        .mx(4)
        .px(10)
        .h(36)
        .gap(10)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.activate(r, cx))
        .child(div().w(12).flex_none().text_color(r.term ? t.working : t.dim).child(r.term ? "●" : "○"))
        .child(div().w(12).flex_none().text_color(t.done).child(r.fav ? "★" : ""))
        .child(div().text_color(t.foreground).child(r.task.name))
        .child(div().flex_1().truncate().text_size(11).text_color(t.dim).child(r.task.detail))
        .child(div().text_size(11).text_color(r.term ? t.working : t.dim).child(r.term ? "running" : ""));
    };
    const heading = (label) =>
      div().h(24).px(14).pt(8).text_size(10.5).font_semibold().text_color(t.dim).child(label);

    // Headings only help when both groups are showing.
    const hasFav = rows.some((r) => r.fav);
    const hasDef = rows.some((r) => !r.fav);
    const heads = hasFav && hasDef ? 2 : 0;
    const items = [];
    rows.forEach((r, i) => {
      if (heads && i === 0) items.push(heading("FAVORITES"));
      if (heads && i > 0 && !r.fav && rows[i - 1].fav) items.push(heading("DEFAULTS"));
      items.push(rowEl(r, i));
    });

    const where = this.root ? `${this.root.split("/").pop()} · ${this.tasksRoot ? FILE : "no " + FILE}` : "";
    const empty = this.filter.trim()
      ? `No matching task. ctrl+f saves “${this.filter.trim()}” as a favorite.`
      : "No tasks here. Type a command and press ctrl+f to save it as a favorite.";

    return v_flex()
      .id("tasks")
      .track_focus(this.handle)
      .w_full()
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        const ctrl = e.modifiers.control;
        if (k === "escape") {
          if (this.naming) this.cancelNaming();
          else return this.close();
        } else if (this.naming) return;
        else if (k === "down" || (ctrl && k === "n")) move(1);
        else if (k === "up" || (ctrl && k === "p")) move(-1);
        else if (ctrl && k === "x") this.stop(rows[this.at]);
        else if (ctrl && k === "r") this.restart(rows[this.at], cx);
        else if (ctrl && k === "f") this.askFavorite(rows[this.at], cx);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex().items_center()
          .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(this.naming ? "New favorite" : "Tasks"))
          .child(div().text_size(11).text_color(t.dim).child(where)),
      )
      .child(
        h_flex().h(36).flex_none().px(10).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        this.naming
          ? v_flex().gap(4).p(10)
              .child(div().text_color(t.foreground).child("Name for this command:"))
              .child(div().text_size(11).text_color(t.dim).child(this.naming.cmd))
              .child(div().text_size(11).text_color(t.dim).child(`in ${rel(this.root, this.naming.cwd) || "."}`))
          : v_flex().id("tasks-list").w_full().h(Math.max(40, Math.min(360, rows.length * 36 + heads * 24 + 8))).min_h(0).overflow_y_scrollbar()
              .when(this.loading, (el) => el.child(div().p(10).text_color(t.dim).child("Looking for tasks…")))
              .when(!this.loading && this.error, (el) => el.child(div().p(10).text_color(t.blocked).child(this.error)))
              .when(!this.loading && !this.error && !rows.length, (el) => el.child(div().p(10).text_color(t.dim).child(empty)))
              .children(items),
      )
      .child(
        div().text_size(11).text_color(t.dim).child(
          this.naming
            ? "enter save · esc back"
            : "enter run/peek · ctrl+n/p move · ctrl+x stop · ctrl+r restart · ctrl+f toggle favorite · esc close",
        ),
      );
  }
}
