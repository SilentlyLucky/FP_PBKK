"use client";
import { Download, Sheet, X } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import {
  PILOT_DOMAINS,
  PILOT_SOURCES,
  REPORT_HEAD,
  type PilotDomain,
  type PilotMode,
  type ReportCell,
  accuracy,
  baselineOf,
  formatId,
  groupMatrix,
  oursOf,
  reportRows,
  scatterLayout,
} from "@/lib/pilot-results";
import s from "./pilot-comparison.module.css";

const TONES = {
  grey: "var(--muted-foreground)",
  blue: "var(--chart-blue)",
  dim: "var(--control-boundary)",
  accent: "var(--accent-text)",
} as const;
function downloadResults(domain: PilotDomain) {
  const link = document.createElement("a");
  link.href =
    domain.id === "math"
      ? "/data/hasil-uji-matematika.xlsx"
      : "/data/hasil-uji-coding.xlsx";
  link.download = link.href.split("/").pop()!;
  link.click();
}

const toneStyle = (mode: PilotMode, fade = 0.65) =>
  ({
    "--c": TONES[mode.tone],
    opacity: mode.faded ? fade : undefined,
  }) as CSSProperties;

function Switch({
  labels,
  value,
  onChange,
  label,
}: {
  labels: readonly string[];
  value: number;
  onChange: (index: number) => void;
  label: string;
}) {
  return (
    <div className={s.switch} role="group" aria-label={label}>
      {labels.map((name, i) => (
        <button
          key={name}
          type="button"
          aria-pressed={value === i}
          onClick={() => onChange(i)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function Scatter({ domain, tail }: { domain: PilotDomain; tail: 0 | 1 }) {
  const [ref, width] = useWidth<HTMLDivElement>(900);
  const layout = scatterLayout(domain, tail, width);
  const { plot } = layout;
  const summary = domain.modes
    .map(
      (m) =>
        `${m.name} ${formatId(accuracy(m, domain), 1)} persen, ${formatId(m.seconds[tail])} detik`,
    )
    .join(". ");
  return (
    <div ref={ref} className={s.chartBox}>
      <svg
        className={s.chart}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={`Akurasi terhadap waktu, ${domain.title}. ${summary}`}
      >
        {layout.yTicks.map((t) => (
          <g key={"y" + t.value}>
            <line
              className={s.grid}
              x1={plot.left}
              x2={plot.right}
              y1={t.y}
              y2={t.y}
            />
            <text
              className={s.tick}
              x={plot.left - 8}
              y={t.y + 4}
              textAnchor="end"
            >
              {t.value}%
            </text>
          </g>
        ))}
        {layout.xTicks.map((t) => (
          <g key={"x" + t.value}>
            <line
              className={s.grid}
              x1={t.x}
              x2={t.x}
              y1={plot.top}
              y2={plot.bottom}
            />
            <text
              className={s.tick}
              x={t.x}
              y={plot.bottom + 18}
              textAnchor="middle"
            >
              {t.value}
            </text>
          </g>
        ))}
        <text
          className={s.tick}
          x={(plot.left + plot.right) / 2}
          y={layout.height - 6}
          textAnchor="middle"
        >
          Detik per soal ({tail ? "P90" : "median"})
        </text>
        <polyline className={s.front} points={layout.front} />
        <text className={s.tick} x={plot.left + 8} y={plot.top + 14}>
          ↖ lebih cepat dan lebih akurat
        </text>
        {layout.points.map((p) => (
          <g key={p.mode.id} style={toneStyle(p.mode, 0.6)}>
            <line
              className={s.whisker}
              x1={p.x}
              x2={p.x}
              y1={p.ciTop}
              y2={p.ciBottom}
            />
            {p.mode.ours && (
              <circle className={s.halo} cx={p.x} cy={p.y} r={13} />
            )}
            <circle
              className={p.mode.id === "v3" ? s.hollow : s.dot}
              cx={p.x}
              cy={p.y}
              r={p.mode.ours ? 7 : 5.5}
            />
          </g>
        ))}
        {layout.points.map((p) => (
          <g
            key={"l" + p.mode.id}
            className={p.mode.ours ? s.oursLabel : undefined}
            opacity={p.mode.faded ? 0.75 : undefined}
          >
            <text className={s.labelTitle} x={p.label.x1} y={p.label.y1 + 12}>
              {p.title}
            </text>
            {!layout.narrow && (
              <text
                className={s.labelDetail}
                x={p.label.x1}
                y={p.label.y1 + 27}
              >
                {p.detail}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}

function RangeBar({ mode, domain }: { mode: PilotMode; domain: PilotDomain }) {
  const value = accuracy(mode, domain);
  return (
    <span
      className={s.range}
      style={toneStyle(mode)}
      title={`IK 95% ${formatId(mode.ci[0], 1)}% sampai ${formatId(mode.ci[1], 1)}%`}
    >
      <i style={{ width: value + "%" }} />
      <em
        style={{ left: mode.ci[0] + "%", width: mode.ci[1] - mode.ci[0] + "%" }}
      />
      <b style={{ left: value + "%" }} />
    </span>
  );
}

function Leaderboard({ domain }: { domain: PilotDomain }) {
  const modes = [...domain.modes].sort((a, b) => b.correct - a.correct);
  return (
    <div className={s.board} role="table" aria-label="Papan peringkat">
      <div className={`${s.boardRow} ${s.boardHead}`} role="row">
        {["Metode", "Akurasi dan IK 95%", "Median", "P90", "Token median"].map(
          (h) => (
            <span key={h} role="columnheader">
              {h}
            </span>
          ),
        )}
      </div>
      {modes.map((m) => (
        <div
          key={m.id}
          role="row"
          className={`${s.boardRow} ${m.ours ? s.ours : ""}`}
        >
          <span role="cell">
            <i className={s.swatch} style={toneStyle(m)} />
            {m.name}
            {m.ours && <span className={s.pill}>Dipakai</span>}
          </span>
          <span role="cell" className={s.boardBar}>
            <RangeBar mode={m} domain={domain} />
            <b>{formatId(accuracy(m, domain), 1)}%</b>
          </span>
          <span role="cell">
            <small className={s.mobile}>Median </small>
            {formatId(m.seconds[0])} dtk
          </span>
          <span role="cell">
            <small className={s.mobile}>P90 </small>
            {formatId(m.seconds[1])} dtk
          </span>
          <span role="cell">
            <small className={s.mobile}>Token </small>
            {formatId(m.tokens[0])}
          </span>
        </div>
      ))}
    </div>
  );
}

function GroupHeatmap({ domain }: { domain: PilotDomain }) {
  const { columns, rows, heat } = groupMatrix(domain);
  return (
    <>
      <div className={s.heat} role="table" aria-label="Akurasi per kelompok">
        <span />
        {columns.map((m) => (
          <span key={m.id} className={s.heatHead} role="columnheader">
            {m.name}
          </span>
        ))}
        {rows.map((r) => (
          <div key={r.name} className={s.heatRow} role="row">
            <span className={s.heatName} role="rowheader">
              {r.name}
              <small>{r.n} uji</small>
            </span>
            {r.cells.map((c, i) => (
              <span
                key={columns[i]!.id}
                role="cell"
                className={`${s.heatCell} ${c.best ? s.top : ""}`}
                style={{ "--h": heat(c.share) + "%" } as CSSProperties}
              >
                <b>{formatId(100 * c.share, 1)}%</b>
                <small>
                  {c.count}/{r.n}
                </small>
              </span>
            ))}
          </div>
        ))}
      </div>
      <div className={s.scale}>
        <small>Rendah</small>
        <i />
        <small>Tinggi</small>
        <span className={s.grow} />
        <small>
          <span className={s.topKey} /> Tertinggi di baris
        </small>
      </div>
    </>
  );
}

const cellText = (v: ReportCell) =>
  typeof v === "number"
    ? formatId(
        v,
        Number.isInteger(v)
          ? 0
          : Math.min(2, String(v).split(".")[1]?.length ?? 0),
      )
    : v;

function TablePreview({
  domain,
  onClose,
}: {
  domain: PilotDomain;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const rows = reportRows([domain]);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={s.dialog}
      onClose={onClose}
      aria-label="Pratinjau data"
    >
      <div className={s.dialogHead}>
        <div>
          <h2>Pratinjau data</h2>
          <small>
            {domain.title} / {domain.attempts} percobaan per mode
          </small>
        </div>
        <button
          type="button"
          className={s.icon}
          aria-label="Tutup pratinjau"
          onClick={() => ref.current?.close()}
        >
          <X size={18} />
        </button>
      </div>
      <div className={s.sheetTable}>
        <table>
          <thead>
            <tr>
              <th className={s.rowNo} />
              {REPORT_HEAD.map((_, i) => (
                <th key={i}>{String.fromCharCode(65 + i)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className={s.rowNo}>1</td>
              {REPORT_HEAD.map((h) => (
                <td key={h} className={s.headCell}>
                  {h}
                </td>
              ))}
            </tr>
            {rows.map((r, i) => (
              <tr key={i} className={r[1] === "Agen v4" ? s.ourRow : undefined}>
                <td className={s.rowNo}>{i + 2}</td>
                {r.map((v, j) => (
                  <td
                    key={j}
                    className={typeof v === "number" ? s.num : undefined}
                  >
                    {cellText(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={s.dialogFoot}>
        <button
          type="button"
          className={s.primary}
          onClick={() => downloadResults(domain)}
        >
          <Download size={16} />
          Unduh hasil uji
        </button>
      </div>
    </dialog>
  );
}

export function PilotComparison() {
  const [domainIndex, setDomainIndex] = useState(0);
  const [tail, setTail] = useState<0 | 1>(0);
  const [preview, setPreview] = useState(false);
  const domain = PILOT_DOMAINS[domainIndex]!;
  const ours = oursOf(domain);
  const base = baselineOf(domain);
  const ratio = base.seconds[0] / ours.seconds[0];

  return (
    <section className={s.section} aria-label="Hasil pilot">
      <div className="report-label">SENOPATI / QWEN3.5-9B / PILOT 0B</div>
      <div className={s.head}>
        <h1 className="report-title">Perbandingan performa</h1>
        <div className={s.actions}>
          <button
            type="button"
            className={s.outline}
            onClick={() => setPreview(true)}
          >
            <Sheet size={16} />
            Pratinjau tabel
          </button>
          <button
            type="button"
            className={s.outline}
            onClick={() => downloadResults(domain)}
          >
            <Download size={16} />
            Unduh hasil uji
          </button>
        </div>
      </div>
      <p className={s.lead}>
        Model yang sama, soal yang sama, cara menjawab berbeda. {domain.set}.{" "}
        {domain.note}
      </p>
      <Switch
        label="Bidang"
        labels={PILOT_DOMAINS.map((d) => d.title)}
        value={domainIndex}
        onChange={setDomainIndex}
      />

      <div className={s.stats}>
        <div>
          <small>Akurasi {ours.name}</small>
          <b className={s.accent}>{formatId(accuracy(ours, domain), 1)}%</b>
          <small>
            {ours.correct} dari {domain.attempts} benar
          </small>
        </div>
        <div>
          <small>Selisih dari {base.name}</small>
          <b className={s.good}>{domain.delta} poin</b>
          <small>{domain.deltaCi}</small>
        </div>
        <div>
          <small>Median waktu</small>
          <b>{formatId(ours.seconds[0])} dtk</b>
          <small>
            {ratio >= 1
              ? `${formatId(ratio, 1)} kali lebih cepat dari `
              : `${formatId(1 / ratio, 1)} kali lebih lama dari `}
            {base.name}
          </small>
        </div>
        <div>
          <small>Waktu P90</small>
          <b className={ours.seconds[1] > base.seconds[1] ? s.warn : undefined}>
            {formatId(ours.seconds[1])} dtk
          </b>
          <small>
            {base.name} {formatId(base.seconds[1])} dtk
          </small>
        </div>
      </div>

      <article className={s.sheet}>
        <div className={s.head}>
          <div className={s.grow}>
            <h2>Akurasi terhadap waktu</h2>
            <small>
              Kiri atas lebih baik. Garis tegak adalah IK 95%. Garis putus
              menghubungkan metode yang tidak dikalahkan metode lain di kedua
              sisi.
            </small>
          </div>
          <Switch
            label="Ukuran waktu"
            labels={["Median", "P90"]}
            value={tail}
            onChange={(i) => setTail(i ? 1 : 0)}
          />
        </div>
        <Scatter domain={domain} tail={tail} />
        <p className={s.verdict}>{domain.verdict}</p>
      </article>

      <article className={s.sheet}>
        <h2>Papan peringkat</h2>
        <Leaderboard domain={domain} />
        <small>{domain.stat}</small>
      </article>

      <article className={s.sheet}>
        <h2>Cara kerja metode</h2>
        <div className={s.methods}>
          {domain.modes.map((m) => (
            <div key={m.id} className={`${s.method} ${m.ours ? s.ours : ""}`}>
              <div className={s.methodHead}>
                <i className={s.swatch} style={toneStyle(m, 0.6)} />
                <b className={s.grow}>{m.name}</b>
                {m.ours && <span className={s.pill}>Dipakai</span>}
              </div>
              <p>{m.how}</p>
              <small className={s.good}>Kelebihan: {m.pro}</small>
              <small className={s.warn}>Kekurangan: {m.con}</small>
            </div>
          ))}
        </div>
      </article>

      <div className={s.duo}>
        <article className={s.sheet}>
          <h2>Alur {ours.name}</h2>
          <ol className={s.flow}>
            {domain.flow.map(([title, text], i) => (
              <li key={title}>
                <span>{i + 1}</span>
                <div>
                  <b>{title}</b>
                  <small>{text}</small>
                </div>
              </li>
            ))}
          </ol>
        </article>
        <article className={s.sheet}>
          <h2>Akurasi per kelompok</h2>
          <GroupHeatmap domain={domain} />
        </article>
      </div>

      <article className={s.sheet}>
        <h2>Sumber data uji</h2>
        <div className={s.sources}>
          {PILOT_SOURCES.map((src) => (
            <a key={src.id} href={src.url} target="_blank" rel="noopener">
              <b>{src.name}</b>
              <span>{src.id}</span>
              <small>{src.note}</small>
            </a>
          ))}
        </div>
        <small>Hasil eksploratif. Semua soal terbit sebelum rilis model.</small>
      </article>

      {preview && (
        <TablePreview domain={domain} onClose={() => setPreview(false)} />
      )}
    </section>
  );
}
