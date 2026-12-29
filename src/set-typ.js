const { Notice, getFrontMatterInfo, parseYaml } = require("obsidian");
const { editFrontmatter, editFrontmatterText } = require("./frontmatter-text");
const { normalizeGlobalOrder, computeSortedKeys, orderedDefaultKeys } = require("./frontmatter-sort");
const { typKeyOf, TYP_PROPERTY, SUBTYP_PROPERTY } = require("./typ-index");
const { getSubtypNames, isSubtypManual } = require("./subtyps");

/* ============================================================
 * Setting a note's TYP without a Templater script
 *
 * The built-in counterpart of a Templater script TYP.js: TYP and
 * SUBTYP, the TYP-Frontmatter for missing or empty properties
 * (fixed shortcuts resolved, script shortcuts through Templater if
 * it is there), the empty leftovers of the previous TYP removed,
 * then sorted. Written comment-preserving through editFrontmatter.
 * ============================================================ */

// "Has a value" as in TYP.js: null, undefined and "" are empty.
const hasValue = (value) => value !== undefined && value !== null && value !== "";
const isPatch = (value) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

// Value of `name` in a plain object, property names case-insensitive like
// Obsidian's (exact spelling first).
function valueOf(object, name) {
  if (!object) return undefined;
  if (Object.prototype.hasOwnProperty.call(object, name)) return object[name];
  const lower = name.toLowerCase();
  const key = Object.keys(object).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : object[key];
}

/* ------------------------------------------------------------
 * Templater without a template
 *
 * Templater builds its `tp` object only while it runs a template.
 * Its Dynamic Processor does it outside of one exactly like this
 * (Templater 2.25): a running config for the file in RunMode
 * DynamicProcessor (4), then the function object in FunctionsMode
 * USER_INTERNAL (1), which includes tp.user.<script>. Undocumented,
 * hence every piece is checked first and any failure means "no tp":
 * the script shortcuts then get their fallback values.
 *
 * The run is registered as a Templater task for the file
 * (start_templater_task/end_templater_task, as Templater does for
 * its own runs). Ending it fires "templater:all-templates-executed",
 * so a script's tp.hooks.on_all_templates_executed callback runs
 * after the frontmatter is written - like under TYP.js - instead of
 * lingering until some unrelated template finishes. While the task
 * is open, Templater's "trigger on new file creation" leaves the
 * file alone.
 * ------------------------------------------------------------ */
const RUN_MODE_DYNAMIC_PROCESSOR = 4;
const FUNCTIONS_MODE_USER_INTERNAL = 1;

function templaterOf(app) {
  const templater = app.plugins?.plugins?.["templater-obsidian"]?.templater;
  const usable =
    typeof templater?.create_running_config === "function" &&
    typeof templater?.functions_generator?.generate_object === "function" &&
    typeof templater?.start_templater_task === "function" &&
    typeof templater?.end_templater_task === "function";
  return usable ? templater : null;
}

// Resolves to { tp, end } or null. end() closes the Templater task and must
// be called once the run is done (also after an error).
//
// The task is keyed by the path at the start: an after-action may rename the
// file before end() (Databridge's fill moves the note into its folder), and
// ending it under the new path would leave the old one in Templater's
// pending set - "all templates executed" would then never fire again.
async function openTemplaterRun(app, file) {
  const templater = templaterOf(app);
  if (!templater) return null;
  const path = file.path;
  templater.start_templater_task(path);
  const end = async () => {
    try {
      await templater.end_templater_task(path);
    } catch (error) {
      console.error("TYP-System: couldn't end the Templater run", error);
    }
  };
  try {
    const config = templater.create_running_config(file, file, RUN_MODE_DYNAMIC_PROCESSOR);
    const tp = await templater.functions_generator.generate_object(config, FUNCTIONS_MODE_USER_INTERNAL);
    if (tp && typeof tp.user === "object") return { tp, end };
  } catch (error) {
    console.error("TYP-System: couldn't create Templater's tp object", error);
  }
  await end();
  return null;
}

/* ------------------------------------------------------------
 * Script shortcuts - the loop of TYP.js
 * ------------------------------------------------------------ */

// Fills the script shortcuts of `values` (the resolved TYP-Frontmatter, script
// keys null) in TYP-Frontmatter order. Same rules as TYP.js:
//   - the note already has a value: the script doesn't run, the default is
//     dropped (the note's value stays anyway)
//   - an earlier script filled the property through its returned object: its
//     value wins, this script doesn't run
//   - script missing or throwing: notice, the fallback value is used
//   - a plain object fills the shortcut's property from its entry and other
//     properties of the TYP (floating ones included) that are still empty
//   - null/"" returned on purpose (ESC in a picker) leaves the property empty
// ctx = { typ, subtyp, key, values, after, args, discard }; after(fn) queues an
// action for after the write; discard() marks the note as not wanted (a new
// note is then trashed after the after-actions if it is still untouched - see
// discardIfUntouched; elsewhere it does nothing).
//
// Returns { afterActions, run, discarded }: run is the open Templater run (or
// null) for the caller to end after the write; discarded() whether a script
// called discard().
async function resolveScriptShortcuts(plugin, file, { typ, subtyp, values, allowedKeys, existing }) {
  let discardCalled = false;
  const discard = () => {
    discardCalled = true;
  };
  const { app } = plugin;
  const shortcuts = plugin.getTypShortcuts(typ, { subtyp });
  const afterActions = [];
  const withoutTemplater = [];
  let run;

  for (const [key, shortcut] of Object.entries(shortcuts)) {
    const name = shortcut.name;
    if (hasValue(valueOf(existing, key))) {
      values[key] = null;
      continue;
    }
    if (hasValue(values[key])) continue;

    // Built on the first script that has to run, so a TYP whose script
    // properties are all filled never touches Templater.
    if (run === undefined) run = await openTemplaterRun(app, file);
    if (!run) {
      withoutTemplater.push(key);
      values[key] = shortcut.fallback ?? null;
      continue;
    }

    const script = run.tp.user[name];
    let result = null;
    let failed = false;
    if (typeof script !== "function") {
      failed = true;
      new Notice(`Templater script "${name}" (property "${key}") not found – fallback value used.`);
    } else {
      try {
        const after = (fn) => afterActions.push({ name, fn });
        const ctx = { typ, subtyp, key, values, after, args: shortcut.args, discard };
        const args = plugin.resolveShortcutArgs(shortcut.params, shortcut.args, { newFile: file, ctx, key });
        result = await script(run.tp, ...args);
      } catch (error) {
        failed = true;
        console.error(`TYP-System: Templater script "${name}" failed`, error);
        new Notice(`Templater script "${name}" (property "${key}") failed: ${error?.message ?? error} – fallback value used.`);
      }
    }

    if (failed) {
      values[key] = shortcut.fallback ?? null;
      continue;
    }
    if (isPatch(result)) {
      values[key] = result[key] ?? null;
      for (const [patchKey, patchValue] of Object.entries(result)) {
        if (patchKey === key || !allowedKeys.has(patchKey) || !hasValue(patchValue)) continue;
        if (!hasValue(values[patchKey])) values[patchKey] = patchValue;
      }
    } else {
      values[key] = result ?? null;
    }
  }

  if (withoutTemplater.length > 0) {
    new Notice(`Script shortcuts need Templater – fallback values used for: ${withoutTemplater.join(", ")}.`);
  }
  return { afterActions, run: run ?? null, discarded: () => discardCalled };
}

/* ------------------------------------------------------------
 * Writing
 * ------------------------------------------------------------ */

// Lower-case keys of a TYP's blocks (TYP-Frontmatter plus Subtyp block,
// floating keys included). Empty for a value that isn't a registered TYP.
function blockKeys(plugin, typ, subtyp) {
  if (!typ) return new Set();
  const { defaults } = plugin.collectBlocks(typ, subtyp, true);
  return new Set(Object.keys(defaults).map((key) => key.toLowerCase()));
}

// The mutation for editFrontmatter. Synchronous and acting only through doc
// (it may run twice, see frontmatter-text.js).
function applyTyp(plugin, doc, { typ, subtyp, values, globalOrder }) {
  // The previous TYP and Subtyp come from the note itself, not the index,
  // which may lag behind the file.
  const previousTyp = typKeyOf(doc.get(doc.findKey(TYP_PROPERTY) ?? TYP_PROPERTY));
  const previousSubtyp = typKeyOf(doc.get(doc.findKey(SUBTYP_PROPERTY) ?? SUBTYP_PROPERTY));

  // TYP and SUBTYP in canonical spelling, like applyTypProperties: a variant
  // such as "typ" is renamed in place, no Subtyp removes SUBTYP.
  doc.set(TYP_PROPERTY, typ);
  if (subtyp) doc.set(SUBTYP_PROPERTY, subtyp);
  else doc.delete(SUBTYP_PROPERTY);

  // TYP-Frontmatter only where the note has no value yet. A property the note
  // already has in another case keeps its spelling; an empty one stays as it
  // is unless there is a value to write (an empty default changes nothing).
  for (const [key, value] of Object.entries(values)) {
    const actual = doc.findKey(key);
    if (actual === undefined) doc.set(key, value);
    else if (!hasValue(doc.get(actual)) && hasValue(value)) doc.set(actual, value);
  }

  // Empty leftovers of the previous TYP: only properties of the previous TYP's
  // and Subtyp's blocks that the new TYP doesn't have (floating keys count as
  // having them). Every other empty property stays - it may be empty on purpose.
  const newKeys = blockKeys(plugin, typ, subtyp);
  const isSystemKey = (key) => [TYP_PROPERTY, SUBTYP_PROPERTY].some((name) => name.toLowerCase() === key);
  for (const key of blockKeys(plugin, previousTyp, previousSubtyp)) {
    if (newKeys.has(key) || isSystemKey(key)) continue;
    const actual = doc.findKey(key);
    if (actual !== undefined && !hasValue(doc.get(actual))) doc.delete(actual);
  }

  // Into sorting order, or new properties (SUBTYP in an existing note, say)
  // would end up last.
  const keys = doc.keys();
  const sorted = computeSortedKeys(keys, globalOrder, orderedDefaultKeys(plugin, typ, subtyp));
  if (!sorted.every((key, i) => key === keys[i])) doc.reorder(sorted);
}

// A note a shortcut script discarded (ctx.discard - Databridge's script after
// ESC, or when the record already had another note): moved to the trash
// (Obsidian's "Deleted files" setting) if it is still untouched - it exists, its
// body is blank, and every property is TYP/SUBTYP, empty, or the value TYP
// wrote (`values`). Resolves true when it was trashed.
async function discardIfUntouched(app, file, values) {
  if (!app.vault.getAbstractFileByPath(file.path)) return false;
  const text = await app.vault.read(file);
  const info = getFrontMatterInfo(text);
  if (text.slice(info.exists ? info.contentStart : 0).trim() !== "") return false;
  let frontmatter = {};
  if (info.exists) {
    try {
      frontmatter = parseYaml(info.frontmatter) ?? {};
    } catch {
      return false;
    }
  }
  const blank = (value) => !hasValue(value) || (Array.isArray(value) && value.every((v) => !hasValue(v)));
  for (const [key, value] of Object.entries(frontmatter)) {
    const lower = key.toLowerCase();
    if (lower === TYP_PROPERTY.toLowerCase() || lower === SUBTYP_PROPERTY.toLowerCase() || blank(value)) continue;
    if (JSON.stringify(valueOf(values, key)) !== JSON.stringify(value)) return false;
  }
  await app.fileManager.trashFile(file);
  return true;
}

// Sets TYP (and Subtyp, or none) of `file` with its TYP-Frontmatter. Resolves
// to the status of the write: "changed", "unchanged" or "skipped" (the
// frontmatter couldn't be changed without losing comments - nothing written,
// the queued after-actions don't run); "discarded" - `discardable` (a note
// "New note with TYP" just created) and a script discarded it, trashed after the
// after-actions (discardIfUntouched).
async function setTypOfFile(plugin, file, { typ, subtyp = null }, { discardable = false } = {}) {
  const { app } = plugin;
  const values = plugin.getTypDefaults(typ, { file, subtyp });
  const allowedKeys = new Set(Object.keys(plugin.getTypDefaults(typ, { includeFloating: true, file, subtyp })));
  const existing = app.metadataCache.getFileCache(file)?.frontmatter ?? {};

  const { afterActions, run, discarded } = await resolveScriptShortcuts(plugin, file, { typ, subtyp, values, allowedKeys, existing });
  try {
    // Read after the scripts: one of them may have waited for input for a while.
    const globalOrder = normalizeGlobalOrder(plugin.settings.globalPropertyOrder);
    const { status } = await editFrontmatter(app, file, (doc) => applyTyp(plugin, doc, { typ, subtyp, values, globalOrder }));
    if (status === "skipped") return status;

    // Queued by the scripts through ctx.after - only now, after the write,
    // and one after the other.
    for (const { name, fn } of afterActions) {
      try {
        await fn();
      } catch (error) {
        console.error(`TYP-System: after-action of Templater script "${name}" failed`, error);
        new Notice(`After-action of Templater script "${name}" failed: ${error?.message ?? error}`);
      }
    }
    if (discardable && discarded() && (await discardIfUntouched(app, file, values))) return "discarded";
    return status;
  } finally {
    await run?.end();
  }
}

const typLabel = (typ, subtyp) => (subtyp ? `${typ} / ${subtyp}` : typ);

const skippedNotice = (file) => new Notice(`TYP of "${file.basename}" couldn't be set without losing comments in its frontmatter.`);

// Command "Set TYP of active note".
async function setTypOfActiveNote(plugin, file) {
  const choice = await plugin.pickTypAndSubtyp({ includeManualOff: false });
  if (!choice) return;
  const status = await setTypOfFile(plugin, file, choice);
  if (status === "skipped") {
    skippedNotice(file);
  } else {
    new Notice(`TYP of "${file.basename}" set to ${typLabel(choice.typ, choice.subtyp)}.`);
  }
}

// A new empty note named like Obsidian's "New note" does ("Untitled",
// "Untitled 1", ...) in `folder`, with `content`. Obsidian's own
// createNewMarkdownFile (undocumented) picks the name in Obsidian's language;
// without it the English name is used.
async function createUntitledNote(app, folder, content) {
  if (typeof app.fileManager.createNewMarkdownFile === "function") {
    return app.fileManager.createNewMarkdownFile(folder, undefined, content);
  }
  const prefix = folder.isRoot() ? "" : folder.path + "/";
  let path = `${prefix}Untitled.md`;
  for (let i = 1; app.vault.getAbstractFileByPath(path); i++) path = `${prefix}Untitled ${i}.md`;
  return app.vault.create(path, content);
}

// Command "New note with TYP": TYP and Subtyp first, then the note in the
// folder of Obsidian's "Default location for new notes", the same TYP logic as
// for the active note, and finally it opens with its title selected for
// renaming - like Obsidian's "New note". choice: { typ, subtyp } for the
// commands of a single TYP (see syncNoteCommands in commands.js), which skip
// the picker.
async function createNoteWithTyp(plugin, choice = null) {
  choice ??= await plugin.pickTypAndSubtyp({ includeManualOff: false });
  if (!choice) return;
  const { app } = plugin;

  const folder = app.fileManager.getNewFileParent(app.workspace.getActiveFile()?.path ?? "");
  // Created with TYP (and SUBTYP) already in place instead of empty: a
  // Templater "trigger on new file creation" that runs TYP.js with
  // skipIfNotEmpty then leaves the note alone instead of opening its picker.
  const initial = editFrontmatterText("", (doc) => {
    doc.set(TYP_PROPERTY, choice.typ);
    if (choice.subtyp) doc.set(SUBTYP_PROPERTY, choice.subtyp);
  }).content;
  const file = await createUntitledNote(app, folder, initial);
  const createdPath = file.path;

  try {
    const status = await setTypOfFile(plugin, file, choice, { discardable: true });
    if (status === "skipped") skippedNotice(file);
  } finally {
    // Opened even if something failed: the note exists either way. With its
    // title selected for renaming only while it is still the "Untitled" just
    // created - an after-action (Databridge filling it from a record) may
    // already have given it its name and folder. Not opened when an
    // after-action removed it or a script discarded it (Databridge's script
    // after ESC, or when the record already had another note - it opens that one).
    if (app.vault.getAbstractFileByPath(file.path)) {
      const rename = file.path === createdPath ? { eState: { rename: "all" } } : {};
      await app.workspace.getLeaf("tab").openFile(file, { active: true, state: { mode: "source" }, ...rename });
    }
  }
}

// One command per TYP and per Subtyp that is manually creatable, "New PROJEKT"
// or "New MEDIA / Film": "New note with TYP" without the picker, for hotkeys
// and buttons. id -> { name, choice }; the id holds the names as they are, so
// a renamed TYP is a new command and loses its hotkey.
function noteCommands(settings) {
  const commands = new Map();
  const add = (typ, subtyp) => commands.set(["new-note", typ, subtyp].filter(Boolean).join("/"), { name: `New ${typLabel(typ, subtyp)}`, choice: { typ, subtyp } });
  for (const typ of settings.typs) {
    if (settings.typManual?.[typ] !== false) add(typ, null);
    for (const subtyp of getSubtypNames(settings, typ)) {
      if (isSubtypManual(settings, typ, subtyp)) add(typ, subtyp);
    }
  }
  return commands;
}

module.exports = { setTypOfFile, setTypOfActiveNote, createNoteWithTyp, noteCommands, discardIfUntouched, __test: { openTemplaterRun } };
