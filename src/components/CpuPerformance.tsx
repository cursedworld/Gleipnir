import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cpuThreadLimit, cpuPreset, type CpuInfo, type CpuOptions } from "../core/cpu";
import { useAppStore } from "../store/appStore";

function useText() {
  const { i18n } = useTranslation();
  return (ru: string, en: string) => (i18n.language.startsWith("ru") ? ru : en);
}

export function CpuFields({
  hardware: h,
  cpu: o,
  change,
}: {
  hardware?: CpuInfo;
  cpu: CpuOptions;
  change: (o: CpuOptions) => void;
}) {
  const text = useText();
  const patch = (v: Partial<CpuOptions>) => change({ ...o, ...v });
  const node = h?.numactl && !!h.domains?.length;
  const local = o.numa === "local" || o.numa === "dual";
  const xeon = h?.microarch && h.haswellKernel;
  return (
    <div className="cpu-fields">
      <div className="btn-row">
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          disabled={!h}
          onClick={() => h && change(cpuPreset(h, o, true))}
        >
          {xeon ? "Xeon · " : ""}
          {text("Скорость", "Speed")}
        </button>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          disabled={!h}
          onClick={() => h && change(cpuPreset(h, o, false))}
        >
          {text("Экономия RAM", "Low RAM")}
        </button>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() => change({ numa: "auto", threads: 0, reserveMiB: o.reserveMiB })}
        >
          {text("Сбросить", "Reset")}
        </button>
      </div>
      <label className="form-field">
        NUMA
        <select
          className="text-input"
          value={o.numa}
          onChange={(e) =>
            patch({ numa: e.target.value as CpuOptions["numa"], threads: 0, batchThreads: 0, pin: false })
          }
        >
          <option value="auto">{text("Авто · все сокеты", "Auto · all sockets")}</option>
          <option value="first" disabled={!h?.firstMask}>
            {text("Первый сокет · только ядра", "First socket · CPU only")}
          </option>
          <option value="off">{text("Планировщик ОС", "OS scheduler")}</option>
          {h?.server.startsWith("/") && (
            <>
              <option value="interleave" disabled={!node || h.nodes < 2}>
                {text("Чередовать память узлов", "Interleave memory")}
              </option>
              <option value="local" disabled={!node}>
                {text("Первый узел · ядра и память", "First node · CPU and RAM")}
              </option>
              <option value="dual" disabled={!node || h.sockets !== 2 || h.domains?.length !== 2 || h.logical < 2}>
                {text("Два сокета · агент и помощник", "Two sockets · agent and worker")}
              </option>
            </>
          )}
        </select>
      </label>
      {o.numa === "dual" && (
        <small>
          {text(
            "Две копии GGUF в RAM. Помощник занимает следующий порт. Потоки задаются на каждый сокет.",
            "Two GGUF copies in RAM. Uses the next port. Threads are per socket.",
          )}
        </small>
      )}
      {h?.server.startsWith("/") && !node && (
        <small>
          {text(
            "Для привязки RAM нужны numactl и данные NUMA.",
            "Memory binding requires numactl and NUMA topology.",
          )}
        </small>
      )}
      {!!h?.domains?.length && !local && o.numa !== "first" && (
        <label>
          <input type="checkbox" checked={!!o.pin} onChange={(e) => patch({ pin: e.target.checked })} />
          {text("Закрепить физические ядра", "Pin physical cores")}
        </label>
      )}
      <div className="cpu-grid">
        <label className="form-field">
          {text("Потоки промпта", "Prompt threads")}
          <input
            className="text-input"
            type="number"
            min={0}
            max={h ? Math.max(1, cpuThreadLimit(h,
              (o.numa === "first" && !(h.firstMask && h.firstCores > 0)) ||
              (o.numa === "dual" && !(h.domains?.length === 2 && h.sockets === 2 && h.logical >= 2))
                ? { ...o, numa: "auto" }
                : o,
            ).max) : undefined}
            value={o.batchThreads || ""}
            placeholder={text("Как у генерации", "Match generation")}
            onChange={(e) => patch({ batchThreads: Number(e.target.value) })}
          />
        </label>
        <label className="form-field">
          {text("Размер батча", "Batch size")}
          <select
            className="text-input"
            value={o.batch ?? 512}
            onChange={(e) => patch({ batch: +e.target.value as CpuOptions["batch"] })}
          >
            {[128, 256, 512, 1024].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <label className="form-field">
          {text("KV-кэш", "KV cache")}
          <select
            className="text-input"
            value={o.kv ?? "f16"}
            onChange={(e) =>
              patch({ kv: e.target.value as CpuOptions["kv"], flash: e.target.value === "q8_0" ? "on" : "auto" })
            }
          >
            <option value="f16">F16</option>
            <option value="q8_0">Q8_0</option>
          </select>
        </label>
        <label className="form-field">
          Flash Attention
          <select
            className="text-input"
            disabled={o.kv === "q8_0"}
            value={o.kv === "q8_0" ? "on" : (o.flash ?? "auto")}
            onChange={(e) => patch({ flash: e.target.value as CpuOptions["flash"] })}
          >
            <option value="auto">{text("Авто", "Auto")}</option>
            <option value="on">{text("Вкл", "On")}</option>
            <option value="off">{text("Выкл", "Off")}</option>
          </select>
        </label>
        <label className="form-field">
          {text("Кэш промпта", "Prompt cache")}
          <select
            className="text-input"
            value={o.prompt ?? "prefix"}
            onChange={(e) => patch({ prompt: e.target.value as CpuOptions["prompt"] })}
          >
            <option value="prefix">{text("Префикс", "Prefix")}</option>
            <option value="reuse">{text("Блоки · 512 МиБ", "Chunks · 512 MiB")}</option>
            <option value="off">{text("Выкл", "Off")}</option>
          </select>
        </label>
        <label className="form-field">
          {text("Предугадывание", "Speculation")}
          <select
            className="text-input"
            value={o.speculate ?? "off"}
            onChange={(e) => patch({ speculate: e.target.value as CpuOptions["speculate"] })}
          >
            <option value="off">{text("Выкл", "Off")}</option>
            <option value="ngram-mod">N-gram Mod</option>
            <option value="ngram-simple">N-gram Simple</option>
          </select>
        </label>
      </div>
      <small>
        {text(
          "N-gram ищет повторы кода. Если GGUF несовместим с Q8 или Flash Attention, верни F16 и «Авто».",
          "N-gram looks for repeated code. For incompatible models, restore F16 and Auto.",
        )}
      </small>
    </div>
  );
}

export function CpuPerformance({ hardware: h }: { hardware?: CpuInfo }) {
  const text = useText();
  const [confirm, setConfirm] = useState(false);
  const model = useAppStore((s) => s.settings.model);
  const id = useAppStore((s) => s.settings.activeModelId);
  const result = useAppStore((s) => s.cpuTune);
  const run = useAppStore((s) => s.optimizeCpu);
  const cancel = useAppStore((s) => s.cancelCpuTune);
  const status = useAppStore((s) => s.modelStatus);
  const busy = useAppStore((s) => s.isRunning || s.setup.running);
  const canTune = !busy && status.state === "stopped" && !!model.scriptPath && model.cpu?.numa !== "dual";
  const channels = h?.channels?.map(([controller, n]) => "MC" + controller + " · " + n).join(" / ");
  return (
    <details className="cpu-performance">
      <summary>
        {text("Производительность CPU", "CPU performance")}
        {status.state === "ready" && status.cpuWorker ? " · 2× NUMA" : ""}
      </summary>
      <div className="cpu-fields">
        {h?.microarch && (
          <strong>
            {h.microarch}
            {h.haswellKernel ? " · AVX2" : ""}
          </strong>
        )}
        {h?.domains?.map((d) => (
          <div key={d.socket + "-" + d.id}>
            NUMA {d.id} · {d.cpus.length} {text("ядер", "cores")} ·{" "}
            {d.freeMiB == null ? "—" : (d.freeMiB / 1024).toFixed(1)} {text("ГиБ свободно", "GiB free")}
          </div>
        ))}
        <small>
          {text("Занятые каналы EDAC", "Populated EDAC channels")} · {channels || text("нет данных", "unknown")}
        </small>
        {status.cpuWorker && (
          <span>
            {text("Помощник", "Worker")} · {status.cpuWorker.url}
          </span>
        )}
        {result?.id === id && (
          <>
            {result.trials.map((trial, i) => (
              <div className="cpu-trial" key={trial.label}>
                <span>
                  {trial.label === "Baseline"
                    ? text("Исходный", "Baseline")
                    : trial.label === "Interleave"
                      ? text("Чередование", "Interleave")
                      : trial.label}
                </span>
                <span>
                  {trial.ms !== undefined
                    ? Math.round(trial.ms) +
                      text(" мс", " ms") +
                      (trial.decodeTps ? " · " + trial.decodeTps.toFixed(1) + text(" т/с", " t/s") : "")
                    : trial.error
                      ? text("Пропущено", "Skipped")
                      : result.index === i && result.running
                        ? "…"
                        : "—"}
                </span>
                {trial.error && <small>{trial.error}</small>}
              </div>
            ))}
            {result.best && (
              <strong>
                {text("Сохранено", "Saved")} ·{" "}
                {result.best === "Baseline" ? text("Исходный", "Baseline") : result.best}
              </strong>
            )}
            {result.error && <small role="alert">{result.error}</small>}
          </>
        )}
        {result?.running ? (
          <button className="btn btn-danger btn-xs" onClick={cancel}>
            {text("Остановить замер", "Cancel tuning")}
          </button>
        ) : confirm && canTune ? (
          <>
            <small>
              {text(
                "Запустить выбранный GGUF несколько раз? Замер сравнит время ответа на 32 токена после прогрева, сохранит самый быстрый вариант и остановит модель. Чаты не используются.",
                "Load the selected GGUF repeatedly? Compares warm 32-token response times, saves the fastest configuration and stops the model. No chats used.",
              )}
            </small>
            <div className="btn-row">
              <button
                className="btn btn-xs btn-primary"
                onClick={() => {
                  setConfirm(false);
                  void run();
                }}
              >
                {text("Запустить замер", "Start tuning")}
              </button>
              <button className="btn btn-xs btn-secondary" onClick={() => setConfirm(false)}>
                {text("Отмена", "Cancel")}
              </button>
            </div>
          </>
        ) : (
          <>
            <button className="btn btn-xs btn-secondary" disabled={!canTune} onClick={() => setConfirm(true)}>
              {text("Оптимизировать под оборудование", "Tune for this hardware")}
            </button>
            {!canTune && (
              <small>
                {text(
                  "Выбери GGUF, один экземпляр и останови сервер.",
                  "Select one GGUF instance and stop the server.",
                )}
              </small>
            )}
          </>
        )}
      </div>
    </details>
  );
}
