import { PageHeading } from "@/components/page-heading";
import { MonitoringWorkspace } from "@/components/monitoring-workspace";

export default function MonitoringPage() {
  return (
    <>
      <PageHeading
        title="Monitoring"
        description="Pantau aktivitas agen, waktu respons, dan pemakaian token proyek."
      />
      <MonitoringWorkspace />
    </>
  );
}
