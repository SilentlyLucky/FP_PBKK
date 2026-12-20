"use client";
import { useState } from "react";
import s from "./charts.module.css";

// Snapshot agregat pilot PromptLab, terpisah dari eksperimen proyek.
const pilot = [
  {
    title: "Coding",
    tag: "LiveCodeBench test6",
    agent: "Agen v4",
    names: ["Baseline Senopati", "Senopati thinking 32K", "Agen v4"],
    n: 175,
    rows: [
      [72, 18, 60.8, 2486, 8192, 34.1, 48.5],
      [88, 125.4, 244.6, 16900, 32768, 43, 57.6],
      [102, 138.7, 346, 18762, 45969, 50.9, 65.3],
    ],
    groups: [
      ["Mudah", 43, 39, 39, 40],
      ["Sedang", 52, 23, 33, 36],
      ["Sulit", 80, 10, 16, 26],
    ],
    delta: "8,00",
    note: "14 tambahan benar, tujuh dari percobaan langsung dan tujuh dari revisi. Semua jawaban benar dari thinking dipertahankan.",
    ci: "4,57 sampai 12,00",
    prob: "0,000122",
    method:
      "175 soal. Waktu mencakup percobaan yang diperlukan serta tes publik. Tes privat hanya untuk penilaian akhir. Interval akurasi memakai metode Wilson.",
    extra: "",
  },
  {
    title: "Matematika",
    tag: "AIME dan HMMT",
    agent: "Agen v4",
    names: ["Baseline Senopati", "Senopati thinking 60K", "Agen v4"],
    n: 273,
    rows: [
      [152, 55.5, 62.4, 7300, 8200, 46.9, 64.1],
      [222, 203.2, 455.7, 26897, 60007, 73.6, 88.6],
      [234, 96.6, 544.1, 17471, 76703, 78, 92.3],
    ],
    groups: [
      ["AIME 2025", 120, 65, 98, 102],
      ["AIME 2026", 120, 74, 101, 105],
      ["HMMT", 33, 13, 23, 27],
    ],
    delta: "4,4",
    note: "Agen v4 paling akurat dengan median waktu separuh thinking 60K. Keunggulan akurasinya belum pasti secara statistik, dan pada 10% soal tersulit agen paling lambat.",
    ci: "-0,4 sampai 9,5",
    prob: "",
    method:
      "93 soal unik. Tiap soal AIME diulang empat kali dan HMMT sekali. Pembanding thinking memakai batas 60.000 token. Waktu agen dihitung dari percobaan paralel yang diperlukan. Interval memakai bootstrap berpasangan per soal.",
    extra:
      "Dibanding Agen v3 selisihnya +12,1 poin, interval 95% dari 7,0 sampai 17,6.",
  },
] as const;
const metrics = ["Akurasi", "Waktu", "Token"];
const fmt = (v: number) =>
  v.toLocaleString("id-ID", { maximumFractionDigits: 2 });
const csv = [
  "Bidang,Dataset,Mode,Benar,Jumlah,Median detik,P90 detik,Median token,P90 token,Batas bawah persen,Batas atas persen",
  ...pilot.flatMap((p) =>
    p.rows.map(([correct, ...rest], i) =>
      [p.title, p.tag, p.names[i], correct, p.n, ...rest].join(","),
    ),
  ),
].join("\r\n");
export function PilotComparison() {
  const [metric, setMetric] = useState(0);
  const [tail, setTail] = useState(false);
  return (
    <section className={s.section} aria-label="Hasil pilot">
      <div className={s.head}>
        <h2>Perbandingan pilot</h2>
        <a
          download="pilot-senopati.csv"
          href={"data:text/csv;charset=utf-8," + encodeURIComponent(csv)}
        >
          Unduh CSV
        </a>
      </div>
      <p>
        Arsip Senopati. Hasil pengujian proyek Anda tersedia di bawah grafik.
      </p>
      <div className={s.controls}>
        {metrics.map((m, i) => (
          <button
            key={m}
            aria-pressed={i === metric}
            onClick={() => setMetric(i)}
          >
            {m}
          </button>
        ))}
        {metric !== 0 && (
          <select
            aria-label="Persentil"
            value={tail ? "90" : "50"}
            onChange={(e) => setTail(e.target.value === "90")}
          >
            <option value="50">Median</option>
            <option value="90">P90</option>
          </select>
        )}
      </div>
      <div className={s.grid}>
        {pilot.map((p) => {
          const idx =
            metric === 0 ? 0 : metric === 1 ? (tail ? 2 : 1) : tail ? 4 : 3;
          const max =
            metric === 0 ? p.n : Math.max(...p.rows.map((r) => r[idx]));
          const names = p.names;
          return (
            <article key={p.title}>
              <h3>{p.title}</h3>
              <p>
                {p.tag} / {p.n} percobaan per mode
              </p>
              {p.rows.map((row, i) => (
                <div className={s.row} key={i}>
                  <div className={s.head}>
                    <span>{names[i]}</span>
                    <strong>
                      {metric === 0
                        ? row[0] + " benar / " + fmt((row[0] / p.n) * 100) + "%"
                        : fmt(row[idx]) + (metric === 1 ? " detik" : " token")}
                    </strong>
                  </div>
                  <div className={s.track}>
                    <i
                      style={{
                        width: (row[idx] / max) * 100 + "%",
                        background: [
                          "var(--muted-foreground)",
                          "var(--accent-text)",
                          "var(--success-text)",
                        ][i],
                      }}
                    />
                  </div>
                </div>
              ))}
              <p>{p.note}</p>
              <details>
                <summary>Rincian akurasi dan metode</summary>
                <table>
                  <thead>
                    <tr>
                      <th>Benar</th>
                      {names.map((n) => (
                        <th key={n}>{n}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {p.groups.map(([label, n, ...scores]) => (
                      <tr key={label}>
                        <th>{label}</th>
                        {scores.map((v, i) => (
                          <td key={i}>
                            {v}/{n}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p>
                  Selisih agen terhadap {names[1]} +{p.delta} poin persentase.
                  Interval 95% dari {p.ci}.
                  {p.prob ? " Nilai p McNemar " + p.prob + "." : ""}
                  {p.extra ? " " + p.extra : ""}
                </p>
                <p>{p.method}</p>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
}
