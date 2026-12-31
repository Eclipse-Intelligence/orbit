import DocumentPage from "../../proposals/document-page";

export const dynamic = "force-dynamic";

export const metadata = { title: "Agreement" };

export default async function AgreementPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <DocumentPage id={id} section="agreements" />;
}
