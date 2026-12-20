import { KnowledgeWorkspace } from "@/components/knowledge-workspace";
import { PageHeading } from "@/components/page-heading";

export default function SourcesPage() {
  return (
    <>
      <PageHeading
        title="Sumber proyek"
        description="Pilih dokumen yang boleh digunakan agen untuk menjawab."
      />
      <KnowledgeWorkspace />
    </>
  );
}
