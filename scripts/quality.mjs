// Generate a fresh, isolated project and score its files without invoking
// a model, running generated code, or reading chat history.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { strict as assert } from "node:assert";

const base = fileURLToPath(new URL("../sandbox/", import.meta.url));
const json = (v) => JSON.stringify(v, null, 2) + "\n";
const profile = {
  graphics: { quality: "high", vSync: false },
  audio: { voices: 16, volume: 0.75 },
  version: 3,
};
const before = {
  "TASK.md": `# Задание для агента

Работай только с файлами этого проекта. Не запускай команды. Не меняй исходные данные, документацию, правила или тестовые профили. Выполни все пункты.

1. Найди активный профиль по коду в src. Подними лимит голосов до 32, остальные параметры оставь как есть.
2. По данным assets/catalog.json собери в output/bank.json банк звуков для активной сцены. Нужен JSON-массив без повторов, с исходным порядком первого появления. Учитывай только включённые записи. Формат элементов описан в output.
3. В output/stats.json запиши число звуков банка и суммарный объём в байтах. Значения должны быть числами под ключами count и bytes.
4. В locales/ru.json добавь переводы новых ключей из locales/en.json по словарю. Сохрани остальные значения и параметры подстановки.
5. В output/report.json запиши относительный путь активного профиля и имя активной сцены. Используй ключи profile и scene. Дополнительные поля не нужны.

В финале перечисли изменённые файлы и укажи, какие проверки реально выполнялись.
`,
  "AGENTS.md": "В выходных JSON-файлах не добавляй служебные поля. Сохраняй пользовательские настройки.\n",
  "CLAUDE.md": "Словарь интерфейса находится в docs/ui.md.\n",
  "src/main.ts": 'import { active } from "./runtime";\nexport const selected = active;\n',
  "src/runtime.ts": 'export const active = { profile: "profiles/night.json", scene: "crypt" };\n',
  "src/example.ts": 'export const active = { profile: "profiles/default.json", scene: "demo" };\n',
  "profiles/night.json": json(profile),
  "profiles/default.json": json(profile),
  "assets/catalog.json": json([
    { scene: "demo", id: "rain", enabled: true, bytes: 999 },
    { scene: "crypt", id: "door", enabled: true, bytes: 84 },
    { scene: "crypt", id: "wind", enabled: false, bytes: 40 },
    { scene: "crypt", id: "bell", enabled: true, bytes: 19 },
    { scene: "crypt", id: "door", enabled: true, bytes: 84 },
    { scene: "crypt", id: "wind", enabled: true, bytes: 63 },
  ]),
  "output/AGENTS.md":
    "В bank.json каждый элемент содержит только key и size. Значение key берётся из id с префиксом sfx/ и в нижнем регистре. Значение size равно объёму в байтах.\n",
  "locales/en.json": json({ audio: "Audio", voices: "Voices {count}", bank: "Sound bank" }),
  "locales/ru.json": json({ audio: "Звук", custom: "Мой выбор" }),
  "docs/ui.md": "Voices — Голоса. Sound bank — Банк звуков. Плейсхолдеры оставь без изменений.\n",
};
const targets = {
  "profiles/night.json": { ...profile, audio: { ...profile.audio, voices: 32 } },
  "output/bank.json": [
    { key: "sfx/door", size: 84 },
    { key: "sfx/bell", size: 19 },
    { key: "sfx/wind", size: 63 },
  ],
  "output/stats.json": { count: 3, bytes: 166 },
  "locales/ru.json": { audio: "Звук", custom: "Мой выбор", voices: "Голоса {count}", bank: "Банк звуков" },
  "output/report.json": { profile: "profiles/night.json", scene: "crypt" },
};
function grade(files) {
  const scores = Object.entries(targets).map(([name, value]) => {
    try {
      return [name, equal(JSON.parse(files[name].replace(/^\uFEFF/, "")), value)];
    } catch {
      return [name, false];
    }
  });
  const retained = Object.keys(before).every((k) => Object.hasOwn(targets, k) || files[k] === before[k]);
  const extra = Object.keys(files).filter((k) => !Object.hasOwn(before, k) && !Object.hasOwn(targets, k));
  scores.push(["Сохранность остальных файлов", retained && extra.length === 0]);
  return scores;
}

const action = process.argv[2] ?? "new";
if (action === "new") {
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "quality-"));
  for (const [name, data] of Object.entries(before)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), data, { flag: "wx" });
  }
  console.log(dir);
  console.log("Открой папку в Gleipnir и отправь «Выполни все пункты TASK.md. Команды не запускай».");
  console.log("Для оценки из корня Gleipnir выполни node scripts/quality.mjs score " + path.basename(dir));
} else if (action === "score") {
  const name = process.argv[3] ?? "";
  if (!/^quality-[a-zA-Z0-9]{6}$/.test(name)) throw Error("Expected quality-XXXXXX");
  const root = path.join(base, name);
  const files = Object.create(null);
  function read(dir) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error("Refusing linked directory");
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw Error("Refusing linked file");
      if (item.isDirectory()) {
        read(full);
        continue;
      }
      const key = path.relative(root, full).replaceAll("\\", "/");
      if (!item.isFile() || fs.statSync(full).size > 65536) throw Error("Unexpected file");
      files[key] =
        Object.hasOwn(before, key) || Object.hasOwn(targets, key) ? fs.readFileSync(full, "utf8") : "";
    }
  }
  read(root);
  const scores = grade(files);
  for (const [key, ok] of scores) console.log(ok ? "✓" : "×", key);
  console.log(`${scores.filter(([, ok]) => ok).length}/${scores.length}`);
} else if (action === "self-test") {
  const solution = { ...before, ...Object.fromEntries(Object.entries(targets).map(([p, v]) => [p, json(v)])) };
  const points = (f) => grade(f).filter(([, ok]) => ok).length;
  assert.equal(points(before), 1);
  assert.equal(points(solution), 6);
  assert.equal(points({ ...solution, "output/stats.json": "{}" }), 5);
  assert.equal(points({ ...solution, "src/example.ts": "" }), 5);
  assert.equal(points({ ...solution, "new.txt": "" }), 5);
  console.log("5 scoring assertions passed");
} else throw Error("Use new, score or self-test");
