import { HardDrive } from "lucide-react";

import { PageHeading } from "@/components/page-heading";
import { LocalWorkspaceStatus } from "@/components/local-workspace-status";
import { OptimizerModelSettings } from "@/components/optimizer-model-picker";
import { ProviderSettings } from "@/components/provider-settings";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import styles from "./settings.module.css";

export default function SettingsPage() {
  return (
    <>
      <PageHeading
        title="Pengaturan"
        description="Pilih satu model optimasi dan satu model utama untuk proyek, lalu sambungkan akun."
      />
      <div className={styles.page}>
        <Card className={styles.providerSection}>
          <CardHeader className={styles.sectionHeader}>
            <div className={styles.sectionHeadingCopy}>
              <CardTitle>Model proyek</CardTitle>
              <CardDescription>
                Model optimasi memperbaiki prompt. Model utama menjawabnya.
              </CardDescription>
            </div>
            <Badge variant="muted">Status dari backend lokal</Badge>
          </CardHeader>
          <CardContent className={styles.providerBody}>
            <OptimizerModelSettings />
            <ProviderSettings />
          </CardContent>
        </Card>

        <LocalWorkspaceStatus />

        <div className={styles.secondaryGrid}>
          <Card>
            <CardHeader className={styles.cardHeader}>
              <div>
                <CardTitle>Batas penggunaan</CardTitle>
                <CardDescription>
                  Batas ini berlaku untuk satu permintaan.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent className={styles.factList}>
              <div>
                <span>Pemanggilan alat per run</span>
                <Badge variant="muted">Maks. 8 · default 8</Badge>
              </div>
              <div>
                <span>Putaran keputusan</span>
                <Badge variant="muted">Maks. 4 · default 4</Badge>
              </div>
              <div>
                <span>Model judge otomatis</span>
                <Badge variant="warning">Nonaktif</Badge>
              </div>
              <p>Batas ini bukan perkiraan performa atau kuota penyedia.</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className={styles.cardHeader}>
              <div>
                <CardTitle>Akses dan data</CardTitle>
                <CardDescription>
                  Informasi yang tersedia pada pemasangan ini.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent className={styles.factList}>
              <div>
                <span>Kunci model</span>
                <Badge variant="muted">Disimpan di server</Badge>
              </div>
              <div>
                <span>Pemeriksaan koneksi</span>
                <Badge variant="muted">Hanya saat dipilih</Badge>
              </div>
              <div>
                <span>Kuota dan tembolok</span>
                <Badge variant="muted">Jika penyedia memberi info</Badge>
              </div>
              <div>
                <span>Root workspace</span>
                <Badge variant="muted">Akses hanya membaca</Badge>
              </div>
              <p>
                Pilih folder di komputer tempat PromptLab berjalan, lalu izinkan
                akses baca sementara. Pilih dan impor file sendiri jika ingin
                menambahkannya sebagai sumber.
              </p>
            </CardContent>
          </Card>
        </div>

        <aside className={styles.note} aria-label="Catatan koneksi">
          <HardDrive size={16} aria-hidden="true" />
          <p>
            Pemeriksaan koneksi hanya berjalan setelah Anda menekan tombol.
            Kunci API hanya dibaca dari konfigurasi server dan tidak pernah
            ditampilkan di halaman ini. Claude Code dapat dipakai sebagai model
            optimasi maupun model utama setelah login.
          </p>
        </aside>
      </div>
    </>
  );
}
