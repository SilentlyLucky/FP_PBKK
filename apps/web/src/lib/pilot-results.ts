// Arsip agregat pilot 0b Senopati (Qwen3.5-9B). Data ini statis dan terpisah
// dari eksperimen proyek, jadi aman dipakai di klien maupun server.

export type PilotTone = "grey" | "blue" | "dim" | "accent";

export interface PilotMode {
  id: string;
  name: string;
  short: string;
  correct: number;
  /** Interval kepercayaan 95% akurasi, dalam persen. */
  ci: readonly [number, number];
  /** Detik per soal: median dan P90. */
  seconds: readonly [number, number];
  /** Token keluaran: median dan P90. */
  tokens: readonly [number, number];
  /** Jumlah benar per kelompok, urutan sama dengan `groups`. */
  groups: readonly number[];
  tone: PilotTone;
  faded?: boolean;
  ours?: boolean;
  how: string;
  pro: string;
  con: string;
}

export interface PilotDomain {
  id: "math" | "code";
  title: string;
  set: string;
  attempts: number;
  note: string;
  groups: readonly (readonly [string, number])[];
  baseline: string;
  modes: readonly PilotMode[];
  flow: readonly (readonly [string, string])[];
  verdict: string;
  delta: string;
  deltaCi: string;
  stat: string;
}

export const PILOT_DOMAINS: readonly PilotDomain[] = [
  {
    id: "math",
    title: "Matematika",
    set: "AIME 2025, AIME 2026, HMMT Februari 2026",
    attempts: 273,
    note: "93 soal unik. AIME diulang empat kali, HMMT sekali.",
    groups: [
      ["AIME 2025", 120],
      ["AIME 2026", 120],
      ["HMMT", 33],
    ],
    baseline: "think60",
    modes: [
      {
        id: "direct",
        name: "Baseline Senopati",
        short: "Baseline",
        correct: 152,
        ci: [46.9, 64.1],
        seconds: [55.5, 62.4],
        tokens: [7300, 8200],
        groups: [65, 74, 13],
        tone: "grey",
        how: "Senopati menjawab langsung tanpa blok thinking. Batas 8.192 token.",
        pro: "Paling cepat",
        con: "Sering salah pada soal sulit",
      },
      {
        id: "think32",
        name: "Senopati thinking 32K",
        short: "Thinking 32K",
        correct: 189,
        ci: [60.1, 78],
        seconds: [205.8, 251.3],
        tokens: [27269, 32776],
        groups: [83, 85, 21],
        tone: "blue",
        faded: true,
        how: "Senopati berpikir panjang sebelum menjawab. Batas 32.768 token.",
        pro: "Akurat bila selesai",
        con: "111 dari 273 kehabisan token",
      },
      {
        id: "think60",
        name: "Senopati thinking 60K",
        short: "Thinking 60K",
        correct: 222,
        ci: [73.6, 88.6],
        seconds: [203.2, 455.7],
        tokens: [26897, 60007],
        groups: [98, 101, 23],
        tone: "blue",
        how: "Senopati berpikir panjang dengan batas 60.000 token, hampir seluruh konteks server.",
        pro: "Pembanding paling adil",
        con: "Lambat pada setiap soal",
      },
      {
        id: "v3",
        name: "Agen v3",
        short: "Agen v3",
        correct: 201,
        ci: [64.8, 81.7],
        seconds: [67.4, 380],
        tokens: [13028, 56962],
        groups: [90, 91, 20],
        tone: "dim",
        how: "Baseline dan TIR, TIR ketiga bila beda, thinking 32K bila tanpa mayoritas.",
        pro: "Median cepat",
        con: "Jawaban terpotong ikut memilih",
      },
      {
        id: "v4",
        name: "Agen v4",
        short: "Agen v4",
        correct: 234,
        ci: [78, 92.3],
        seconds: [96.6, 544.1],
        tokens: [17471, 76703],
        groups: [102, 105, 27],
        tone: "accent",
        ours: true,
        how: "Suara hanya dari jawaban yang selesai, thinking 60K bila belum ada mayoritas.",
        pro: "Paling akurat, median separuh thinking 60K",
        con: "10% soal tersulit paling lambat",
      },
    ],
    flow: [
      [
        "Baseline dan TIR",
        "Berjalan paralel. Bila keduanya selesai dan sama, langsung dijawab.",
      ],
      [
        "TIR ketiga",
        "Dipanggil bila belum sepakat. Jawaban yang terpotong tidak ikut memilih.",
      ],
      [
        "Senopati thinking 60K",
        "Hanya bila belum ada dua jawaban sah yang sama.",
      ],
      [
        "Lencana",
        "Terverifikasi 144/149 benar, Selesai penuh 88/99, Ragu 2/25.",
      ],
    ],
    verdict:
      "Agen v4 paling akurat dengan median waktu separuh Senopati thinking 60K. Keunggulan akurasinya belum pasti secara statistik, dan pada 10% soal tersulit agen paling lambat.",
    delta: "+4,4",
    deltaCi: "IK 95% dari -0,4 sampai 9,5",
    stat: "Interval bootstrap berpasangan per soal. Dibanding Agen v3 selisihnya +12,1 poin (IK 7,0 sampai 17,6).",
  },
  {
    id: "code",
    title: "Coding",
    set: "LiveCodeBench test6",
    attempts: 175,
    note: "175 soal, satu percobaan per soal. Dinilai dengan tes publik dan privat resmi.",
    groups: [
      ["Mudah", 43],
      ["Sedang", 52],
      ["Sulit", 80],
    ],
    baseline: "think60",
    modes: [
      {
        id: "direct",
        name: "Baseline Senopati",
        short: "Baseline",
        correct: 72,
        ci: [34.1, 48.5],
        seconds: [18, 60.8],
        tokens: [2486, 8192],
        groups: [39, 23, 10],
        tone: "grey",
        how: "Senopati menulis solusi langsung tanpa blok thinking. Batas 8.192 token.",
        pro: "Paling cepat",
        con: "Lemah pada soal sedang dan sulit",
      },
      {
        id: "think32",
        name: "Senopati thinking 32K",
        short: "Thinking 32K",
        correct: 88,
        ci: [43, 57.6],
        seconds: [125.4, 244.6],
        tokens: [16900, 32768],
        groups: [39, 33, 16],
        tone: "blue",
        faded: true,
        how: "Senopati berpikir panjang sebelum menulis kode. Batas 32.768 token.",
        pro: "Kuat di soal sedang",
        con: "65 dari 175 terpotong atau berulang",
      },
      {
        id: "think60",
        name: "Senopati thinking 60K",
        short: "Thinking 60K",
        correct: 98,
        ci: [48.6, 63.1],
        seconds: [126.2, 287.7],
        tokens: [16800, 37712],
        groups: [40, 35, 23],
        tone: "blue",
        how: "Senopati berpikir panjang dengan batas 60.000 token. Soal yang selesai di 32K memakai hasil yang sama, 65 soal sisanya dijalankan ulang.",
        pro: "Pembanding paling adil, +10 benar dari 32K",
        con: "Tanpa pemeriksaan, 29 soal berputar berulang",
      },
      {
        id: "v4",
        name: "Agen v4",
        short: "Agen v4",
        correct: 102,
        ci: [50.9, 65.3],
        seconds: [138.7, 346],
        tokens: [18762, 45969],
        groups: [40, 36, 26],
        tone: "accent",
        ours: true,
        how: "Thinking, uji contoh publik, lalu solusi langsung dan satu revisi bila gagal.",
        pro: "+4 jawaban benar dari thinking 60K, terbanyak di soal sulit",
        con: "Median 12,5 detik lebih lama",
      },
    ],
    flow: [
      ["Senopati thinking 32K", "Menulis solusi pertama."],
      ["Uji contoh publik", "Dijalankan di sandbox. Bila lolos, selesai."],
      ["Jawaban langsung", "Solusi kedua tanpa thinking, lalu diuji."],
      ["Revisi", "Kode dan pesan gagal dikirim balik untuk diperbaiki sekali."],
    ],
    verdict:
      "Agen v4 unggul 4 jawaban benar dari Senopati thinking 60K, dengan median waktu 12,5 detik lebih lama. Selisih itu belum pasti secara statistik. Hampir seluruh keunggulan atas thinking 32K berasal dari jatah token, bukan dari agennya.",
    delta: "+2,3",
    deltaCi: "IK 95% dari -1,7 sampai 6,3",
    stat: "Interval bootstrap berpasangan, uji McNemar eksak p 0,42. Dibanding thinking 32K selisihnya +8,0 poin (IK 4,6 sampai 12,0, p 0,0001), dan thinking 60K sendiri menambah 10 jawaban benar dari 32K (p 0,002).",
  },
];

export const PILOT_SOURCES: readonly {
  name: string;
  id: string;
  url: string;
  note: string;
}[] = [
  {
    name: "AIME 2025",
    id: "MathArena/aime_2025",
    url: "https://huggingface.co/datasets/MathArena/aime_2025/tree/c94da77eb22bbd6439e62a323bec18493a421302",
    note: "30 soal, CC BY-NC-SA 4.0",
  },
  {
    name: "AIME 2026",
    id: "MathArena/aime_2026",
    url: "https://huggingface.co/datasets/MathArena/aime_2026/tree/d61f486805306e6e6b5913504c07763a99e1b112",
    note: "30 soal, CC BY-NC-SA 4.0",
  },
  {
    name: "HMMT Februari 2026",
    id: "MathArena/hmmt_feb_2026",
    url: "https://huggingface.co/datasets/MathArena/hmmt_feb_2026/tree/589a53fe152febc0f4f99f3e561007bf8da8e664",
    note: "33 soal, CC BY-NC-SA 4.0",
  },
  {
    name: "LiveCodeBench test6",
    id: "livecodebench/code_generation_lite",
    url: "https://huggingface.co/datasets/livecodebench/code_generation_lite/tree/0fe84c3912ea0c4d4a78037083943e8f0c4dd505",
    note: "175 soal, Januari sampai April 2025",
  },
  {
    name: "Penilai LiveCodeBench",
    id: "LiveCodeBench/LiveCodeBench",
    url: "https://github.com/LiveCodeBench/LiveCodeBench",
    note: "Tes publik dan privat resmi, MIT",
  },
  {
    name: "Model",
    id: "Qwen/Qwen3.5-9B",
    url: "https://github.com/QwenLM/Qwen3.5",
    note: "Dirilis 2 Maret 2026",
  },
];

export const formatId = (value: number, digits = 0) =>
  value.toLocaleString("id-ID", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });

export const accuracy = (mode: PilotMode, domain: PilotDomain) =>
  (100 * mode.correct) / domain.attempts;

export function oursOf(domain: PilotDomain): PilotMode {
  const mode = domain.modes.find((m) => m.ours);
  if (!mode) throw new Error(`Pilot ${domain.id} tidak punya mode agen`);
  return mode;
}

export function baselineOf(domain: PilotDomain): PilotMode {
  const mode = domain.modes.find((m) => m.id === domain.baseline);
  if (!mode) throw new Error(`Pilot ${domain.id} tidak punya pembanding`);
  return mode;
}

/** Metode yang tidak dikalahkan metode lain pada waktu dan akurasi sekaligus. */
export function paretoFront(modes: readonly PilotMode[], tail: 0 | 1) {
  const sorted = [...modes].sort(
    (a, b) => a.seconds[tail] - b.seconds[tail] || b.correct - a.correct,
  );
  const front: PilotMode[] = [];
  for (const mode of sorted) {
    const last = front.at(-1);
    if (!last || mode.correct > last.correct) front.push(mode);
  }
  return front;
}

export interface Box {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

export interface ScatterPoint {
  mode: PilotMode;
  x: number;
  y: number;
  ciTop: number;
  ciBottom: number;
  title: string;
  detail: string;
  label: Box;
}

export interface ScatterLayout {
  width: number;
  height: number;
  narrow: boolean;
  plot: { left: number; right: number; top: number; bottom: number };
  xTicks: { value: number; x: number }[];
  yTicks: { value: number; y: number }[];
  front: string;
  points: ScatterPoint[];
}

const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) *
  Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));

/**
 * Tata letak grafik akurasi terhadap waktu dalam piksel nyata, termasuk
 * penempatan label yang menghindari titik dan label lain.
 */
export function scatterLayout(
  domain: PilotDomain,
  tail: 0 | 1,
  available: number,
): ScatterLayout {
  const width = Math.round(Math.max(320, Math.min(1080, available)));
  const narrow = width < 560;
  const height = narrow ? 330 : 360;
  const plot = { left: 44, right: width - 14, top: 16, bottom: height - 44 };
  const modes = domain.modes;
  const top = Math.max(...modes.map((m) => m.seconds[tail])) * 1.08;
  const step = [10, 20, 25, 50, 100, 200].find((s) => top / s <= 6) ?? 500;
  const xMax = Math.ceil(top / step) * step;
  const yMin =
    Math.floor((Math.min(...modes.map((m) => m.ci[0])) - 4) / 10) * 10;
  const X = (v: number) => plot.left + ((plot.right - plot.left) * v) / xMax;
  const Y = (v: number) =>
    plot.top + ((plot.bottom - plot.top) * (100 - v)) / (100 - yMin);

  const xTicks = [];
  for (let v = 0; v <= xMax; v += step) xTicks.push({ value: v, x: X(v) });
  const yTicks = [];
  for (let v = yMin; v <= 100; v += 10) yTicks.push({ value: v, y: Y(v) });

  const front = paretoFront(modes, tail)
    .map((m) => `${X(m.seconds[tail])},${Y(accuracy(m, domain))}`)
    .join(" ");

  const raw = modes.map((mode) => ({
    mode,
    x: X(mode.seconds[tail]),
    y: Y(accuracy(mode, domain)),
  }));
  // Kotak petunjuk "lebih cepat dan lebih akurat" di kiri atas.
  const taken: Box[] = [
    { x1: plot.left, x2: plot.left + 200, y1: plot.top, y2: plot.top + 22 },
  ];
  const points = raw.map((p): ScatterPoint => {
    const title = narrow ? p.mode.short : p.mode.name;
    const detail = `${formatId(accuracy(p.mode, domain), 1)}% / ${formatId(p.mode.seconds[tail])} dtk`;
    const w = Math.max(title.length * 7.8, narrow ? 0 : detail.length * 6.7);
    const h = narrow ? 16 : 31;
    const candidates: [number, number, "start" | "end" | "middle"][] = [
      [13, -h / 2 - 1, "start"],
      [-13, -h / 2 - 1, "end"],
      [9, -h - 9, "start"],
      [9, 9, "start"],
      [-9, -h - 9, "end"],
      [-9, 9, "end"],
      [-w / 2, -h - 13, "middle"],
      [-w / 2, 13, "middle"],
      // Titik berdekatan: geser label ke atas atau bawah satu sampai tiga baris.
      ...[1, 2, 3].flatMap((k): [number, number, "start" | "end"][] => [
        [13, -h / 2 - 1 - k * (h + 4), "start"],
        [13, -h / 2 - 1 + k * (h + 4), "start"],
        [-13, -h / 2 - 1 - k * (h + 4), "end"],
        [-13, -h / 2 - 1 + k * (h + 4), "end"],
      ]),
    ];
    let best: Box | undefined;
    let bestScore = Infinity;
    for (const [dx, dy, anchor] of candidates) {
      const x1 = anchor === "end" ? p.x + dx - w : p.x + dx;
      const box = { x1, x2: x1 + w, y1: p.y + dy, y2: p.y + dy + h };
      let score =
        box.x1 < plot.left + 2 ||
        box.x2 > plot.right ||
        box.y1 < plot.top ||
        box.y2 > plot.bottom
          ? 1e7
          : 0;
      for (const other of taken) score += overlap(box, other);
      for (const q of raw)
        if (q !== p)
          score +=
            3 *
            overlap(box, {
              x1: q.x - 9,
              x2: q.x + 9,
              y1: q.y - 9,
              y2: q.y + 9,
            });
      if (score < bestScore) {
        bestScore = score;
        best = box;
      }
      if (score === 0) break;
    }
    const label = best!;
    taken.push(label);
    return {
      ...p,
      ciTop: Y(p.mode.ci[1]),
      ciBottom: Y(p.mode.ci[0]),
      title,
      detail,
      label,
    };
  });

  return { width, height, narrow, plot, xTicks, yTicks, front, points };
}

export const REPORT_HEAD = [
  "Bidang",
  "Metode",
  "Benar",
  "Total",
  "Akurasi (%)",
  "IK bawah (%)",
  "IK atas (%)",
  "Detik median",
  "Detik P90",
  "Token median",
  "Token P90",
] as const;

export type ReportCell = string | number;

export function reportRows(
  domains: readonly PilotDomain[] = PILOT_DOMAINS,
): ReportCell[][] {
  return domains.flatMap((d) =>
    d.modes.map((m) => [
      d.title,
      m.name,
      m.correct,
      d.attempts,
      Number(accuracy(m, d).toFixed(2)),
      ...m.ci,
      ...m.seconds,
      ...m.tokens,
    ]),
  );
}

const csvCell = (v: ReportCell) =>
  typeof v === "string" && /[",\r\n]/.test(v)
    ? `"${v.replaceAll('"', '""')}"`
    : String(v);

/** CSV dengan BOM agar Excel membaca huruf dengan benar. */
export function reportCsv(rows: ReportCell[][] = reportRows()) {
  return (
    "\ufeff" +
    [[...REPORT_HEAD], ...rows]
      .map((r) => r.map(csvCell).join(","))
      .join("\r\n")
  );
}

/** Persentase per kelompok untuk heatmap, beserta rentang warnanya. */
export function groupMatrix(domain: PilotDomain) {
  const columns = [domain.modes[0]!, baselineOf(domain), oursOf(domain)];
  const rows = domain.groups.map(([name, n], i) => {
    const counts = columns.map((m) => m.groups[i]!);
    const best = Math.max(...counts);
    return {
      name,
      n,
      cells: counts.map((count) => ({
        count,
        share: count / n,
        best: count === best,
      })),
    };
  });
  const shares = rows.flatMap((r) => r.cells.map((c) => c.share));
  const lo = Math.min(...shares);
  const hi = Math.max(...shares);
  const heat = (share: number) =>
    Math.round(8 + (50 * (share - lo)) / (hi - lo || 1));
  return { columns, rows, heat };
}
