import { PilotComparison } from "@/components/pilot-comparison";
import { ExperimentsWorkspace } from "@/components/experiments-workspace";
import { PageHeading } from "@/components/page-heading";

export default function ExperimentsPage() {
  return (
    <>
      <PageHeading
        title="Pengujian"
        description="Bandingkan hasil pilot atau uji prompt sendiri dengan dan tanpa optimasi."
      />
      <PilotComparison />
      <ExperimentsWorkspace />
    </>
  );
}
