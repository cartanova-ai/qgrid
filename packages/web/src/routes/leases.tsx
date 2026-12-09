import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { TokenLeasePanel } from "@/components/qgrid/TokenLeasePanel";

const leasesSearchSchema = z.object({
  days: z.coerce
    .number()
    .transform((v): 1 | 7 | 30 => (v === 1 ? 1 : v === 30 ? 30 : 7))
    .default(7),
  groupBy: z.enum(["token", "borrower"]).default("token"),
  token: z.string().optional(),
  borrower: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
});

export type LeasesSearch = z.infer<typeof leasesSearchSchema>;

export const Route = createFileRoute("/leases")({
  validateSearch: leasesSearchSchema,
  component: LeasesPage,
});

function LeasesPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <div className="max-w-[78rem] mx-auto">
      <TokenLeasePanel
        search={search}
        onSearchChange={(next) => navigate({ search: next, replace: true })}
      />
    </div>
  );
}
