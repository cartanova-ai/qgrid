import { createFileRoute } from "@tanstack/react-router";

import { RequestLogTable } from "@/components/qgrid/RequestLogTable";
import { logsSearchSchema } from "@/lib/request-log-list";

export const Route = createFileRoute("/logs")({
  validateSearch: logsSearchSchema,
  component: LogsPage,
});

function LogsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <div className="max-w-[100rem] mx-auto">
      <RequestLogTable search={search} onSearchChange={(next) => navigate({ search: next })} />
    </div>
  );
}
