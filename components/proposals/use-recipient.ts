import { useEffect, useState } from "react";
import { searchCompaniesAction } from "@/app/(crm)/actions";
import { proposalOptionsAction } from "@/app/(crm)/proposals/actions";
import type { Product, Template } from "@/lib/proposals/catalogue";
import { reloadIfStaleDeploy } from "@/lib/stale-deploy";

export type CompanyOption = { id: string; name: string };
type ContactOption = { id: string; name: string; email: string | null; jobTitle: string | null };

function sameName(name: string, text: string) {
  return name.trim().toLowerCase() === text.trim().toLowerCase();
}

export function useRecipient(preset: CompanyOption | null, contactId: string | null) {
  const [company, setCompany] = useState(preset);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<{ text: string; rows: CompanyOption[] }>({ text: "", rows: [] });
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [contactOptions, setContactOptions] = useState<{ companyId: string | null; list: ContactOption[] }>({ companyId: null, list: [] });
  const [contact, setContact] = useState(contactId ?? "");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void proposalOptionsAction(company?.id ?? null).then((result) => {
      if (!live) return;
      if (result.error || !result.data) {
        setTemplates([]);
        setError(result.error ?? "Couldn't load templates.");
        return;
      }
      setTemplates(result.data.templates);
      setProducts(result.data.products);
      setContactOptions({ companyId: company?.id ?? null, list: result.data.contacts });
      setContact((current) => (current && result.data!.contacts.some((item) => item.id === current) ? current : (result.data!.contacts[0]?.id ?? "")));
    }, (problem: unknown) => {
      if (!live) return;
      setTemplates([]);
      if (!reloadIfStaleDeploy(problem)) setError("Couldn't load templates. Try again.");
    });
    return () => {
      live = false;
    };
  }, [company?.id]);

  useEffect(() => {
    const text = query.trim();
    if (company || text.length < 2) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void searchCompaniesAction(text).then((rows) => {
        if (!live) return;
        const found = rows.map((row) => ({ id: row.id, name: row.name }));
        if (found.length === 1 && sameName(found[0].name, text)) {
          setCompany(found[0]);
          setContact("");
          setContactOptions({ companyId: null, list: [] });
        } else setSearch({ text, rows: found });
      });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, company]);

  const contacts = company && contactOptions.companyId === company.id ? contactOptions.list : [];
  const loadingContacts = Boolean(company) && contactOptions.companyId !== company?.id;
  const person = contacts.some((item) => item.id === contact) ? contact : "";

  function chooseCompany(next: CompanyOption | null) {
    setCompany(next);
    setContact("");
    setContactOptions({ companyId: null, list: [] });
  }

  function pickFromSearch() {
    const text = query.trim();
    if (search.text !== text) return;
    const match = search.rows.find((row) => sameName(row.name, text)) ?? search.rows[0];
    if (match) chooseCompany(match);
  }

  const blocker = !company
    ? "Choose a company."
    : !templates || loadingContacts
      ? null
      : contacts.length === 0
        ? `Add a contact at ${company.name} first.`
        : !person
          ? "Choose a contact."
          : null;

  return {
    company,
    query,
    setQuery,
    results: search.rows,
    chooseCompany,
    pickFromSearch,
    contacts,
    loading: !templates || loadingContacts,
    contact,
    setContact,
    person,
    templates,
    products,
    blocker,
    error,
    setError,
  };
}
