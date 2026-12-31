import DocumentPage from "../document-page";

export const dynamic = "force-dynamic";

export const metadata = { title: "Proposal" };

export default async function ProposalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <DocumentPage id={id} section="proposals" />;
}
