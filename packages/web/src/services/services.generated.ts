/**
 * @generated
 * 직접 수정하지 마세요.
 */

/* oxlint-disable */

import { type AsyncIdConfig } from "@sonamu-kit/react-components/components";
import {
  queryOptions,
  useQuery,
  useInfiniteQuery,
  infiniteQueryOptions,
  useMutation,
  type UseMutationOptions,
} from "@tanstack/react-query";
import { type AxiosProgressEvent } from "axios";
import qs from "qs";

import { MonitLogChunk, MonitServerInfo, MonitStats } from "./monit/monit.types";
import {
  QueryInput,
  QueryOutput,
  CreateRunInput,
  AppendStepInput,
  FinishRunInput,
  TokenStats,
  TotalCostByTokenResponse,
  AntigravityRegisterResult,
  AntigravityAccountCreated,
  AntigravityLoginStart,
  AntigravityStatusResponse,
  OAuthStartResult,
  GrokDeviceCodeStart,
  GrokDevicePollResult,
  GenerateImagesInput,
  GenerateImagesOutput,
  VideoStartInput,
  VideoStartOutput,
  VideoStatusInput,
  VideoStatusOutput,
  TranscribeInput,
  TranscribeOutput,
  SpeakInput,
  SpeakOutput,
  DecideInput,
  DecideOutput,
  LiveCallInput,
  LiveCallOutput,
  TranscribeStreamOutEvents,
  TranscribeStreamInEvents,
  UsageResponse,
  HealthResponse,
  ModelCatalog,
} from "./qgrid/qgrid.types";
import {
  RequestLogStepListParams,
  RequestLogStepSaveParams,
} from "./request-log-step/request-log-step.types";
import {
  RequestLogListParams,
  RequestLogSaveParams,
  ToolView,
} from "./request-log/request-log.types";
import { SettingListParams, SettingsResponse, SettingApplies } from "./setting/setting.types";
import {
  TokenLeaseSubsetKey,
  TokenLeaseSubsetMapping,
  TokenSubsetKey,
  TokenSubsetMapping,
  SettingSubsetKey,
  SettingSubsetMapping,
  RequestLogStepSubsetKey,
  RequestLogStepSubsetMapping,
  RequestLogSubsetKey,
  RequestLogSubsetMapping,
} from "./sonamu.generated";
import {
  type ListResult,
  type FilterQuery,
  fetch,
  type EventHandlers,
  type SSEStreamOptions,
  type WebSocketChannelOptions,
  useSSEStream,
  useWebSocketChannel,
  toFormData,
  dedupeAndFlatten,
  useRefreshable,
} from "./sonamu.shared";
import {
  TokenLeaseListParams,
  TokenLeaseSummaryParams,
  TokenLeaseSummaryOutput,
  StartTokenLeaseInput,
  StartTokenLeaseOutput,
  ReportTokenLeaseInput,
  TokenLeaseReportOutput,
  FinishTokenLeaseInput,
} from "./token-lease/token-lease.types";
import { TokenListParams, TokenCredentials } from "./token/token.types";

export namespace TokenLeaseService {
  export async function getTokenLeases<
    T extends TokenLeaseSubsetKey,
    LP extends TokenLeaseListParams,
  >(subset: T, rawParams?: LP): Promise<ListResult<LP, TokenLeaseSubsetMapping[T]>> {
    return fetch({
      method: "GET",
      url: `/api/tokenLease/findMany?${qs.stringify({ subset, rawParams })}`,
    });
  }

  export const getTokenLeasesQueryOptions = <
    T extends TokenLeaseSubsetKey,
    LP extends TokenLeaseListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    queryOptions({
      queryKey: ["TokenLease", "getTokenLeases", subset, rawParams],
      queryFn: () => getTokenLeases(subset, rawParams),
    });

  export const useTokenLeases = <T extends TokenLeaseSubsetKey, LP extends TokenLeaseListParams>(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getTokenLeasesQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export const getTokenLeasesInfiniteQueryOptions = <
    T extends TokenLeaseSubsetKey,
    LP extends TokenLeaseListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    infiniteQueryOptions({
      queryKey: ["TokenLease", "getTokenLeases", "infinite", subset, rawParams],
      queryFn: ({ pageParam }) => getTokenLeases(subset, { ...rawParams, page: pageParam }),
      initialPageParam: 1 as number,
      getNextPageParam: (lastPage, allPages) => {
        const total = (lastPage as { total?: number })?.total ?? 0;
        const loaded = allPages.reduce(
          (sum, p) => sum + ((p as { rows?: unknown[] })?.rows?.length ?? 0),
          0,
        );
        return loaded < total ? allPages.length + 1 : undefined;
      },
      select: dedupeAndFlatten,
    });

  export const useTokenLeasesInfinite = <
    T extends TokenLeaseSubsetKey,
    LP extends TokenLeaseListParams,
  >(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useInfiniteQuery({
        ...getTokenLeasesInfiniteQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export async function getTokenLeaseSummary(
    rawParams?: TokenLeaseSummaryParams,
  ): Promise<TokenLeaseSummaryOutput> {
    return fetch({
      method: "GET",
      url: `/api/tokenLease/summary?${qs.stringify({ rawParams })}`,
    });
  }

  export const getTokenLeaseSummaryQueryOptions = (rawParams?: TokenLeaseSummaryParams) =>
    queryOptions({
      queryKey: ["TokenLease", "getTokenLeaseSummary", rawParams],
      queryFn: () => getTokenLeaseSummary(rawParams),
    });

  export const useTokenLeaseSummary = (
    rawParams?: TokenLeaseSummaryParams,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getTokenLeaseSummaryQueryOptions(rawParams),
        ...options,
      }),
    );

  export async function start(input: StartTokenLeaseInput): Promise<StartTokenLeaseOutput> {
    return fetch({
      method: "POST",
      url: `/api/tokenLease/start`,
      data: { input },
    });
  }

  export const useStartMutation = () =>
    useMutation({
      mutationFn: (params: { input: StartTokenLeaseInput }) =>
        TokenLeaseService.start(params.input),
    });

  export async function report(input: ReportTokenLeaseInput): Promise<TokenLeaseReportOutput> {
    return fetch({
      method: "POST",
      url: `/api/tokenLease/report`,
      data: { input },
    });
  }

  export const useReportMutation = () =>
    useMutation({
      mutationFn: (params: { input: ReportTokenLeaseInput }) =>
        TokenLeaseService.report(params.input),
    });

  export async function finish(input: FinishTokenLeaseInput): Promise<TokenLeaseReportOutput> {
    return fetch({
      method: "POST",
      url: `/api/tokenLease/finish`,
      data: { input },
    });
  }

  export const useFinishMutation = () =>
    useMutation({
      mutationFn: (params: { input: FinishTokenLeaseInput }) =>
        TokenLeaseService.finish(params.input),
    });
}

export namespace TokenService {
  export async function getToken<T extends TokenSubsetKey>(
    subset: T,
    id: number,
  ): Promise<TokenSubsetMapping[T]> {
    return fetch({
      method: "GET",
      url: `/api/token/findById?${qs.stringify({ subset, id })}`,
    });
  }

  export const getTokenQueryOptions = <T extends TokenSubsetKey>(subset: T, id: number) =>
    queryOptions({
      queryKey: ["Token", "getToken", subset, id],
      queryFn: () => getToken(subset, id),
    });

  export const useToken = <T extends TokenSubsetKey>(
    subset: T,
    id: number,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getTokenQueryOptions(subset, id),
        ...options,
      }),
    );

  export async function getTokens<T extends TokenSubsetKey, LP extends TokenListParams>(
    subset: T,
    rawParams?: LP,
  ): Promise<ListResult<LP, TokenSubsetMapping[T]>> {
    return fetch({
      method: "GET",
      url: `/api/token/findMany?${qs.stringify({ subset, rawParams })}`,
    });
  }

  export const getTokensQueryOptions = <T extends TokenSubsetKey, LP extends TokenListParams>(
    subset: T,
    rawParams?: LP,
  ) =>
    queryOptions({
      queryKey: ["Token", "getTokens", subset, rawParams],
      queryFn: () => getTokens(subset, rawParams),
    });

  export const useTokens = <T extends TokenSubsetKey, LP extends TokenListParams>(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getTokensQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export const getTokensInfiniteQueryOptions = <
    T extends TokenSubsetKey,
    LP extends TokenListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    infiniteQueryOptions({
      queryKey: ["Token", "getTokens", "infinite", subset, rawParams],
      queryFn: ({ pageParam }) => getTokens(subset, { ...rawParams, page: pageParam }),
      initialPageParam: 1 as number,
      getNextPageParam: (lastPage, allPages) => {
        const total = (lastPage as { total?: number })?.total ?? 0;
        const loaded = allPages.reduce(
          (sum, p) => sum + ((p as { rows?: unknown[] })?.rows?.length ?? 0),
          0,
        );
        return loaded < total ? allPages.length + 1 : undefined;
      },
      select: dedupeAndFlatten,
    });

  export const useTokensInfinite = <T extends TokenSubsetKey, LP extends TokenListParams>(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useInfiniteQuery({
        ...getTokensInfiniteQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export async function reorder(ids: number[]): Promise<{ done: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/token/reorder`,
      data: { ids },
    });
  }

  export const useReorderMutation = () =>
    useMutation({
      mutationFn: (params: { ids: number[] }) => TokenService.reorder(params.ids),
    });

  export async function del(ids: number[]): Promise<number> {
    return fetch({
      method: "POST",
      url: `/api/token/del`,
      data: { ids },
    });
  }

  export const useDelMutation = () =>
    useMutation({
      mutationFn: (params: { ids: number[] }) => TokenService.del(params.ids),
    });
}

export namespace SettingService {
  export async function getSetting<T extends SettingSubsetKey>(
    subset: T,
    id: number,
  ): Promise<SettingSubsetMapping[T]> {
    return fetch({
      method: "GET",
      url: `/api/setting/findById?${qs.stringify({ subset, id })}`,
    });
  }

  export const getSettingQueryOptions = <T extends SettingSubsetKey>(subset: T, id: number) =>
    queryOptions({
      queryKey: ["Setting", "getSetting", subset, id],
      queryFn: () => getSetting(subset, id),
    });

  export const useSetting = <T extends SettingSubsetKey>(
    subset: T,
    id: number,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getSettingQueryOptions(subset, id),
        ...options,
      }),
    );

  export async function getSettings<T extends SettingSubsetKey, LP extends SettingListParams>(
    subset: T,
    rawParams?: LP,
  ): Promise<ListResult<LP, SettingSubsetMapping[T]>> {
    return fetch({
      method: "GET",
      url: `/api/setting/findMany?${qs.stringify({ subset, rawParams })}`,
    });
  }

  export const getSettingsQueryOptions = <T extends SettingSubsetKey, LP extends SettingListParams>(
    subset: T,
    rawParams?: LP,
  ) =>
    queryOptions({
      queryKey: ["Setting", "getSettings", subset, rawParams],
      queryFn: () => getSettings(subset, rawParams),
    });

  export const useSettings = <T extends SettingSubsetKey, LP extends SettingListParams>(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getSettingsQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export const getSettingsInfiniteQueryOptions = <
    T extends SettingSubsetKey,
    LP extends SettingListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    infiniteQueryOptions({
      queryKey: ["Setting", "getSettings", "infinite", subset, rawParams],
      queryFn: ({ pageParam }) => getSettings(subset, { ...rawParams, page: pageParam }),
      initialPageParam: 1 as number,
      getNextPageParam: (lastPage, allPages) => {
        const total = (lastPage as { total?: number })?.total ?? 0;
        const loaded = allPages.reduce(
          (sum, p) => sum + ((p as { rows?: unknown[] })?.rows?.length ?? 0),
          0,
        );
        return loaded < total ? allPages.length + 1 : undefined;
      },
      select: dedupeAndFlatten,
    });

  export const useSettingsInfinite = <T extends SettingSubsetKey, LP extends SettingListParams>(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useInfiniteQuery({
        ...getSettingsInfiniteQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export async function getSettingList(): Promise<SettingsResponse> {
    return fetch({
      method: "GET",
      url: `/api/setting/listSettings`,
    });
  }

  export const getSettingListQueryOptions = () =>
    queryOptions({
      queryKey: ["Setting", "getSettingList"],
      queryFn: () => getSettingList(),
    });

  export const useSettingList = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...getSettingListQueryOptions(),
        ...options,
      }),
    );

  export async function updateSetting(
    key: string,
    value: string,
  ): Promise<{ applies: SettingApplies }> {
    return fetch({
      method: "POST",
      url: `/api/setting/updateSetting`,
      data: { key, value },
    });
  }

  export const useUpdateSettingMutation = () =>
    useMutation({
      mutationFn: (params: { key: string; value: string }) =>
        SettingService.updateSetting(params.key, params.value),
    });

  export async function resetSetting(key: string): Promise<{ applies: SettingApplies }> {
    return fetch({
      method: "POST",
      url: `/api/setting/resetSetting`,
      data: { key },
    });
  }

  export const useResetSettingMutation = () =>
    useMutation({
      mutationFn: (params: { key: string }) => SettingService.resetSetting(params.key),
    });

  export async function triggerExpiryReminder(): Promise<{ sent: number }> {
    return fetch({
      method: "POST",
      url: `/api/setting/triggerExpiryReminder`,
    });
  }

  export const useTriggerExpiryReminderMutation = () =>
    useMutation({
      mutationFn: (params: void) => SettingService.triggerExpiryReminder(),
    });
}

export namespace RequestLogStepService {
  export async function getRequestLogStep<T extends RequestLogStepSubsetKey>(
    subset: T,
    id: number,
  ): Promise<RequestLogStepSubsetMapping[T]> {
    return fetch({
      method: "GET",
      url: `/api/requestLogStep/findById?${qs.stringify({ subset, id })}`,
    });
  }

  export const getRequestLogStepQueryOptions = <T extends RequestLogStepSubsetKey>(
    subset: T,
    id: number,
  ) =>
    queryOptions({
      queryKey: ["RequestLogStep", "getRequestLogStep", subset, id],
      queryFn: () => getRequestLogStep(subset, id),
    });

  export const useRequestLogStep = <T extends RequestLogStepSubsetKey>(
    subset: T,
    id: number,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getRequestLogStepQueryOptions(subset, id),
        ...options,
      }),
    );

  export async function getRequestLogSteps<
    T extends RequestLogStepSubsetKey,
    LP extends RequestLogStepListParams,
  >(subset: T, rawParams?: LP): Promise<ListResult<LP, RequestLogStepSubsetMapping[T]>> {
    return fetch({
      method: "GET",
      url: `/api/requestLogStep/findMany?${qs.stringify({ subset, rawParams })}`,
    });
  }

  export const getRequestLogStepsQueryOptions = <
    T extends RequestLogStepSubsetKey,
    LP extends RequestLogStepListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    queryOptions({
      queryKey: ["RequestLogStep", "getRequestLogSteps", subset, rawParams],
      queryFn: () => getRequestLogSteps(subset, rawParams),
    });

  export const useRequestLogSteps = <
    T extends RequestLogStepSubsetKey,
    LP extends RequestLogStepListParams,
  >(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getRequestLogStepsQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export const getRequestLogStepsInfiniteQueryOptions = <
    T extends RequestLogStepSubsetKey,
    LP extends RequestLogStepListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    infiniteQueryOptions({
      queryKey: ["RequestLogStep", "getRequestLogSteps", "infinite", subset, rawParams],
      queryFn: ({ pageParam }) => getRequestLogSteps(subset, { ...rawParams, page: pageParam }),
      initialPageParam: 1 as number,
      getNextPageParam: (lastPage, allPages) => {
        const total = (lastPage as { total?: number })?.total ?? 0;
        const loaded = allPages.reduce(
          (sum, p) => sum + ((p as { rows?: unknown[] })?.rows?.length ?? 0),
          0,
        );
        return loaded < total ? allPages.length + 1 : undefined;
      },
      select: dedupeAndFlatten,
    });

  export const useRequestLogStepsInfinite = <
    T extends RequestLogStepSubsetKey,
    LP extends RequestLogStepListParams,
  >(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useInfiniteQuery({
        ...getRequestLogStepsInfiniteQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export async function save(spa: RequestLogStepSaveParams[]): Promise<number[]> {
    return fetch({
      method: "POST",
      url: `/api/requestLogStep/save`,
      data: { spa },
    });
  }

  export const useSaveMutation = () =>
    useMutation({
      mutationFn: (params: { spa: RequestLogStepSaveParams[] }) =>
        RequestLogStepService.save(params.spa),
    });

  export async function del(ids: number[]): Promise<number> {
    return fetch({
      method: "POST",
      url: `/api/requestLogStep/del`,
      data: { ids },
    });
  }

  export const useDelMutation = () =>
    useMutation({
      mutationFn: (params: { ids: number[] }) => RequestLogStepService.del(params.ids),
    });
}

export namespace RequestLogService {
  export async function getRequestLog<T extends RequestLogSubsetKey>(
    subset: T,
    id: number,
  ): Promise<RequestLogSubsetMapping[T]> {
    return fetch({
      method: "GET",
      url: `/api/requestLog/findById?${qs.stringify({ subset, id })}`,
    });
  }

  export const getRequestLogQueryOptions = <T extends RequestLogSubsetKey>(subset: T, id: number) =>
    queryOptions({
      queryKey: ["RequestLog", "getRequestLog", subset, id],
      queryFn: () => getRequestLog(subset, id),
    });

  export const useRequestLog = <T extends RequestLogSubsetKey>(
    subset: T,
    id: number,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getRequestLogQueryOptions(subset, id),
        ...options,
      }),
    );

  export async function getRequestLogs<
    T extends RequestLogSubsetKey,
    LP extends RequestLogListParams,
  >(subset: T, rawParams?: LP): Promise<ListResult<LP, RequestLogSubsetMapping[T]>> {
    return fetch({
      method: "GET",
      url: `/api/requestLog/findMany?${qs.stringify({ subset, rawParams })}`,
    });
  }

  export const getRequestLogsQueryOptions = <
    T extends RequestLogSubsetKey,
    LP extends RequestLogListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    queryOptions({
      queryKey: ["RequestLog", "getRequestLogs", subset, rawParams],
      queryFn: () => getRequestLogs(subset, rawParams),
    });

  export const useRequestLogs = <T extends RequestLogSubsetKey, LP extends RequestLogListParams>(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useQuery({
        ...getRequestLogsQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export const getRequestLogsInfiniteQueryOptions = <
    T extends RequestLogSubsetKey,
    LP extends RequestLogListParams,
  >(
    subset: T,
    rawParams?: LP,
  ) =>
    infiniteQueryOptions({
      queryKey: ["RequestLog", "getRequestLogs", "infinite", subset, rawParams],
      queryFn: ({ pageParam }) => getRequestLogs(subset, { ...rawParams, page: pageParam }),
      initialPageParam: 1 as number,
      getNextPageParam: (lastPage, allPages) => {
        const total = (lastPage as { total?: number })?.total ?? 0;
        const loaded = allPages.reduce(
          (sum, p) => sum + ((p as { rows?: unknown[] })?.rows?.length ?? 0),
          0,
        );
        return loaded < total ? allPages.length + 1 : undefined;
      },
      select: dedupeAndFlatten,
    });

  export const useRequestLogsInfinite = <
    T extends RequestLogSubsetKey,
    LP extends RequestLogListParams,
  >(
    subset: T,
    rawParams?: LP,
    options?: { enabled?: boolean },
  ) =>
    useRefreshable(
      useInfiniteQuery({
        ...getRequestLogsInfiniteQueryOptions(subset, rawParams),
        ...options,
      }),
    );

  export async function save(spa: RequestLogSaveParams[]): Promise<number[]> {
    return fetch({
      method: "POST",
      url: `/api/requestLog/save`,
      data: { spa },
    });
  }

  export const useSaveMutation = () =>
    useMutation({
      mutationFn: (params: { spa: RequestLogSaveParams[] }) => RequestLogService.save(params.spa),
    });

  export async function responseTypeTs(
    id: number,
  ): Promise<{ typescript: string | null; zod: string | null }> {
    return fetch({
      method: "GET",
      url: `/api/requestLog/responseTypeTs?${qs.stringify({ id })}`,
    });
  }

  export const responseTypeTsQueryOptions = (id: number) =>
    queryOptions({
      queryKey: ["RequestLog", "responseTypeTs", id],
      queryFn: () => responseTypeTs(id),
    });

  export const useResponseTypeTs = (id: number, options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...responseTypeTsQueryOptions(id),
        ...options,
      }),
    );

  export async function toolsView(id: number): Promise<ToolView[]> {
    return fetch({
      method: "GET",
      url: `/api/requestLog/toolsView?${qs.stringify({ id })}`,
    });
  }

  export const toolsViewQueryOptions = (id: number) =>
    queryOptions({
      queryKey: ["RequestLog", "toolsView", id],
      queryFn: () => toolsView(id),
    });

  export const useToolsView = (id: number, options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...toolsViewQueryOptions(id),
        ...options,
      }),
    );

  export async function del(ids: number[]): Promise<number> {
    return fetch({
      method: "POST",
      url: `/api/requestLog/del`,
      data: { ids },
    });
  }

  export const useDelMutation = () =>
    useMutation({
      mutationFn: (params: { ids: number[] }) => RequestLogService.del(params.ids),
    });
}

export namespace QgridService {
  export async function query(args: QueryInput): Promise<QueryOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/query`,
      data: { args },
    });
  }

  export const useQueryMutation = () =>
    useMutation({
      mutationFn: (params: { args: QueryInput }) => QgridService.query(params.args),
    });

  export async function prepareStream(
    args: QueryInput,
  ): Promise<{ streamId: string; toolCallIdPrefix: string }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/prepareStream`,
      data: { args },
    });
  }

  export const usePrepareStreamMutation = () =>
    useMutation({
      mutationFn: (params: { args: QueryInput }) => QgridService.prepareStream(params.args),
    });

  export function useQueryStream(
    params: { streamId: string },
    handlers: EventHandlers<
      {
        delta: {
          text: string;
        };
        toolCall: {
          toolCallId: string;
          toolName: string;
          input: string;
        };
        done: {
          requestLogId?: number;
          text: string;
          model?: string;
          requestedModel?: string;
          modelFallbacks?: {
            trigger: "refusal";
            fromModel: string;
            toModel: string;
            category?: string;
            explanation?: string;
          }[];
          tokenName?: string;
          finishReason: "stop" | "tool-calls";
          usage: {
            input_tokens: number;
            output_tokens: number;
            reasoning_tokens: number;
            cache_creation_input_tokens: number;
            cache_creation_5m_input_tokens?: number;
            cache_creation_1h_input_tokens?: number;
            cache_read_input_tokens: number;
          };
          durationMs: number;
          ttftMs: number;
          costUsd: number;
          costSource: "provider" | "pricing_table" | "mixed";
          providerMetadata?: {
            xai?: {
              costInUsdTicks?: number;
              contextWindow?: number;
            };
          };
          content:
            | {
                type: "text";
                text: string;
              }
            | {
                type: "tool-call";
                toolCallId: string;
                toolName: string;
                input: string;
              }
            | {
                type: "image";
                data: string;
                mediaType?: "image/png" | "image/jpeg" | "image/webp";
                revisedPrompt?: string | null;
                generation?: {
                  route: "codex-images" | "codex-responses";
                  model?: string;
                  background?: string;
                  quality?: string;
                  size?: string;
                  usage?: {
                    input_tokens: number;
                    output_tokens: number;
                    total_tokens: number;
                    input_tokens_details?: {
                      image_tokens: number;
                      text_tokens: number;
                      cached_tokens?: number;
                    };
                    output_tokens_details?: {
                      image_tokens: number;
                      text_tokens: number;
                    };
                  };
                };
              }[];
          runContext?: {
            requestLogId?: number;
            threadCoord?: {
              workerId: number;
              threadId: string;
              epoch: number;
              systemHash: string;
            };
          };
        };
        error: {
          message: string;
        };
      } & { end?: () => void }
    >,
    options: SSEStreamOptions,
  ) {
    return useSSEStream<{
      delta: {
        text: string;
      };
      toolCall: {
        toolCallId: string;
        toolName: string;
        input: string;
      };
      done: {
        requestLogId?: number;
        text: string;
        model?: string;
        requestedModel?: string;
        modelFallbacks?: {
          trigger: "refusal";
          fromModel: string;
          toModel: string;
          category?: string;
          explanation?: string;
        }[];
        tokenName?: string;
        finishReason: "stop" | "tool-calls";
        usage: {
          input_tokens: number;
          output_tokens: number;
          reasoning_tokens: number;
          cache_creation_input_tokens: number;
          cache_creation_5m_input_tokens?: number;
          cache_creation_1h_input_tokens?: number;
          cache_read_input_tokens: number;
        };
        durationMs: number;
        ttftMs: number;
        costUsd: number;
        costSource: "provider" | "pricing_table" | "mixed";
        providerMetadata?: {
          xai?: {
            costInUsdTicks?: number;
            contextWindow?: number;
          };
        };
        content:
          | {
              type: "text";
              text: string;
            }
          | {
              type: "tool-call";
              toolCallId: string;
              toolName: string;
              input: string;
            }
          | {
              type: "image";
              data: string;
              mediaType?: "image/png" | "image/jpeg" | "image/webp";
              revisedPrompt?: string | null;
              generation?: {
                route: "codex-images" | "codex-responses";
                model?: string;
                background?: string;
                quality?: string;
                size?: string;
                usage?: {
                  input_tokens: number;
                  output_tokens: number;
                  total_tokens: number;
                  input_tokens_details?: {
                    image_tokens: number;
                    text_tokens: number;
                    cached_tokens?: number;
                  };
                  output_tokens_details?: {
                    image_tokens: number;
                    text_tokens: number;
                  };
                };
              };
            }[];
        runContext?: {
          requestLogId?: number;
          threadCoord?: {
            workerId: number;
            threadId: string;
            epoch: number;
            systemHash: string;
          };
        };
      };
      error: {
        message: string;
      };
    }>(`/api/qgrid/queryStream`, params, handlers, options);
  }

  export async function createRun(input: CreateRunInput): Promise<{ requestLogId: number }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/createRun`,
      data: { input },
    });
  }

  export const useCreateRunMutation = () =>
    useMutation({
      mutationFn: (params: { input: CreateRunInput }) => QgridService.createRun(params.input),
    });

  export async function appendStep(input: AppendStepInput): Promise<{ stepId: number }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/appendStep`,
      data: { input },
    });
  }

  export const useAppendStepMutation = () =>
    useMutation({
      mutationFn: (params: { input: AppendStepInput }) => QgridService.appendStep(params.input),
    });

  export async function finishRun(input: FinishRunInput): Promise<{ ok: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/finishRun`,
      data: { input },
    });
  }

  export const useFinishRunMutation = () =>
    useMutation({
      mutationFn: (params: { input: FinishRunInput }) => QgridService.finishRun(params.input),
    });

  export async function stats(): Promise<TokenStats[]> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/stats`,
    });
  }

  export const statsQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "stats"],
      queryFn: () => stats(),
    });

  export const useStats = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...statsQueryOptions(),
        ...options,
      }),
    );

  export async function totalCost(
    params?: RequestLogListParams,
  ): Promise<{ usd: number; unknownImageCostCount: number; unknownCostCount: number }> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/totalCost?${qs.stringify({ params })}`,
    });
  }

  export const totalCostQueryOptions = (params?: RequestLogListParams) =>
    queryOptions({
      queryKey: ["Qgrid", "totalCost", params],
      queryFn: () => totalCost(params),
    });

  export const useTotalCost = (params?: RequestLogListParams, options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...totalCostQueryOptions(params),
        ...options,
      }),
    );

  export async function totalCostByToken(): Promise<TotalCostByTokenResponse> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/totalCostByToken`,
    });
  }

  export const totalCostByTokenQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "totalCostByToken"],
      queryFn: () => totalCostByToken(),
    });

  export const useTotalCostByToken = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...totalCostByTokenQueryOptions(),
        ...options,
      }),
    );

  export async function projectNames(): Promise<{ names: string[] }> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/projectNames`,
    });
  }

  export const projectNamesQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "projectNames"],
      queryFn: () => projectNames(),
    });

  export const useProjectNames = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...projectNamesQueryOptions(),
        ...options,
      }),
    );

  export async function modelNames(): Promise<{ names: string[] }> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/modelNames`,
    });
  }

  export const modelNamesQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "modelNames"],
      queryFn: () => modelNames(),
    });

  export const useModelNames = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...modelNamesQueryOptions(),
        ...options,
      }),
    );

  export async function addToken(
    provider: string,
    credentials: TokenCredentials,
    name: string,
  ): Promise<{ added: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/addToken`,
      data: { provider, credentials, name },
    });
  }

  export const useAddTokenMutation = () =>
    useMutation({
      mutationFn: (params: { provider: string; credentials: TokenCredentials; name: string }) =>
        QgridService.addToken(params.provider, params.credentials, params.name),
    });

  export async function updateToken(
    id: number,
    name?: string,
    quotaThreshold?: number | null,
    weight?: number,
    keepaliveEnabled?: boolean,
  ): Promise<{ updated: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/updateToken`,
      data: { id, name, quotaThreshold, weight, keepaliveEnabled },
    });
  }

  export async function removeToken(id: number): Promise<{ removed: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/removeToken`,
      data: { id },
    });
  }

  export const useRemoveTokenMutation = () =>
    useMutation({
      mutationFn: (params: { id: number }) => QgridService.removeToken(params.id),
    });

  export async function toggleToken(id: number): Promise<{ active: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/toggleToken`,
      data: { id },
    });
  }

  export const useToggleTokenMutation = () =>
    useMutation({
      mutationFn: (params: { id: number }) => QgridService.toggleToken(params.id),
    });

  export async function registerAntigravity(tokenId?: number): Promise<AntigravityRegisterResult> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/registerAntigravity`,
      data: { tokenId },
    });
  }

  export const useRegisterAntigravityMutation = () =>
    useMutation({
      mutationFn: (params: { tokenId: number }) => QgridService.registerAntigravity(params.tokenId),
    });

  export async function addAntigravityAccount(name: string): Promise<AntigravityAccountCreated> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/addAntigravityAccount`,
      data: { name },
    });
  }

  export const useAddAntigravityAccountMutation = () =>
    useMutation({
      mutationFn: (params: { name: string }) => QgridService.addAntigravityAccount(params.name),
    });

  export async function startAntigravityLogin(tokenId: number): Promise<AntigravityLoginStart> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/startAntigravityLogin`,
      data: { tokenId },
    });
  }

  export const useStartAntigravityLoginMutation = () =>
    useMutation({
      mutationFn: (params: { tokenId: number }) =>
        QgridService.startAntigravityLogin(params.tokenId),
    });

  export async function completeAntigravityLogin(
    tokenId: number,
    code: string,
  ): Promise<AntigravityRegisterResult> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/completeAntigravityLogin`,
      data: { tokenId, code },
    });
  }

  export const useCompleteAntigravityLoginMutation = () =>
    useMutation({
      mutationFn: (params: { tokenId: number; code: string }) =>
        QgridService.completeAntigravityLogin(params.tokenId, params.code),
    });

  export async function cancelAntigravityLogin(tokenId: number): Promise<{ cancelled: boolean }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/cancelAntigravityLogin`,
      data: { tokenId },
    });
  }

  export const useCancelAntigravityLoginMutation = () =>
    useMutation({
      mutationFn: (params: { tokenId: number }) =>
        QgridService.cancelAntigravityLogin(params.tokenId),
    });

  export async function antigravityStatus(): Promise<AntigravityStatusResponse> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/antigravityStatus`,
    });
  }

  export const antigravityStatusQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "antigravityStatus"],
      queryFn: () => antigravityStatus(),
    });

  export const useAntigravityStatus = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...antigravityStatusQueryOptions(),
        ...options,
      }),
    );

  export async function oauthStart(name: string): Promise<OAuthStartResult> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/oauthStart`,
      data: { name },
    });
  }

  export const useOauthStartMutation = () =>
    useMutation({
      mutationFn: (params: { name: string }) => QgridService.oauthStart(params.name),
    });

  export async function oauthComplete(
    pastedCode: string,
  ): Promise<{ added: boolean; name: string }> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/oauthComplete`,
      data: { pastedCode },
    });
  }

  export const useOauthCompleteMutation = () =>
    useMutation({
      mutationFn: (params: { pastedCode: string }) => QgridService.oauthComplete(params.pastedCode),
    });

  export async function oauthStartOpenAI(name: string): Promise<OAuthStartResult> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/oauthStartOpenAI`,
      data: { name },
    });
  }

  export const useOauthStartOpenAIMutation = () =>
    useMutation({
      mutationFn: (params: { name: string }) => QgridService.oauthStartOpenAI(params.name),
    });

  export async function oauthStartGrok(name: string): Promise<OAuthStartResult> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/oauthStartGrok`,
      data: { name },
    });
  }

  export const useOauthStartGrokMutation = () =>
    useMutation({
      mutationFn: (params: { name: string }) => QgridService.oauthStartGrok(params.name),
    });

  export async function oauthStartGrokDevice(name: string): Promise<GrokDeviceCodeStart> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/oauthStartGrokDevice`,
      data: { name },
    });
  }

  export const useOauthStartGrokDeviceMutation = () =>
    useMutation({
      mutationFn: (params: { name: string }) => QgridService.oauthStartGrokDevice(params.name),
    });

  export async function oauthPollGrokDevice(deviceCode: string): Promise<GrokDevicePollResult> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/oauthPollGrokDevice`,
      data: { deviceCode },
    });
  }

  export const useOauthPollGrokDeviceMutation = () =>
    useMutation({
      mutationFn: (params: { deviceCode: string }) =>
        QgridService.oauthPollGrokDevice(params.deviceCode),
    });

  export async function generateImages(params: GenerateImagesInput): Promise<GenerateImagesOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/generateImages`,
      data: { params },
    });
  }

  export const useGenerateImagesMutation = () =>
    useMutation({
      mutationFn: (params: { params: GenerateImagesInput }) =>
        QgridService.generateImages(params.params),
    });

  export async function videoStart(params: VideoStartInput): Promise<VideoStartOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/videoStart`,
      data: { params },
    });
  }

  export const useVideoStartMutation = () =>
    useMutation({
      mutationFn: (params: { params: VideoStartInput }) => QgridService.videoStart(params.params),
    });

  export async function videoStatus(params: VideoStatusInput): Promise<VideoStatusOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/videoStatus`,
      data: { params },
    });
  }

  export const useVideoStatusMutation = () =>
    useMutation({
      mutationFn: (params: { params: VideoStatusInput }) => QgridService.videoStatus(params.params),
    });

  export async function transcribe(params: TranscribeInput): Promise<TranscribeOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/transcribe`,
      data: { params },
    });
  }

  export const useTranscribeMutation = () =>
    useMutation({
      mutationFn: (params: { params: TranscribeInput }) => QgridService.transcribe(params.params),
    });

  export async function speak(params: SpeakInput): Promise<SpeakOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/speak`,
      data: { params },
    });
  }

  export const useSpeakMutation = () =>
    useMutation({
      mutationFn: (params: { params: SpeakInput }) => QgridService.speak(params.params),
    });

  export async function decide(params: DecideInput): Promise<DecideOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/decide`,
      data: { params },
    });
  }

  export const useDecideMutation = () =>
    useMutation({
      mutationFn: (params: { params: DecideInput }) => QgridService.decide(params.params),
    });

  export async function liveCall(params: LiveCallInput): Promise<LiveCallOutput> {
    return fetch({
      method: "POST",
      url: `/api/qgrid/liveCall`,
      data: { params },
    });
  }

  export const useLiveCallMutation = () =>
    useMutation({
      mutationFn: (params: { params: LiveCallInput }) => QgridService.liveCall(params.params),
    });

  export function useTranscribeStream(
    params: {},
    handlers: EventHandlers<TranscribeStreamOutEvents>,
    options: WebSocketChannelOptions = {},
  ) {
    return useWebSocketChannel<TranscribeStreamOutEvents, TranscribeStreamInEvents>(
      `/api/qgrid/transcribeStream`,
      params,
      handlers,
      options,
    );
  }

  export async function usage(tokenId?: number): Promise<UsageResponse> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/usage?${qs.stringify({ tokenId })}`,
    });
  }

  export const usageQueryOptions = (tokenId?: number) =>
    queryOptions({
      queryKey: ["Qgrid", "usage", tokenId],
      queryFn: () => usage(tokenId),
    });

  export const useUsage = (tokenId?: number, options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...usageQueryOptions(tokenId),
        ...options,
      }),
    );

  export async function health(): Promise<HealthResponse> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/health`,
    });
  }

  export const healthQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "health"],
      queryFn: () => health(),
    });

  export const useHealth = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...healthQueryOptions(),
        ...options,
      }),
    );

  export async function models(): Promise<ModelCatalog> {
    return fetch({
      method: "GET",
      url: `/api/qgrid/models`,
    });
  }

  export const modelsQueryOptions = () =>
    queryOptions({
      queryKey: ["Qgrid", "models"],
      queryFn: () => models(),
    });

  export const useModels = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...modelsQueryOptions(),
        ...options,
      }),
    );
}

export namespace MonitService {
  export async function monitLogs(cursor?: number): Promise<MonitLogChunk> {
    return fetch({
      method: "GET",
      url: `/api/monit/monitLogs?${qs.stringify({ cursor })}`,
    });
  }

  export const monitLogsQueryOptions = (cursor?: number) =>
    queryOptions({
      queryKey: ["Monit", "monitLogs", cursor],
      queryFn: () => monitLogs(cursor),
    });

  export const useMonitLogs = (cursor?: number, options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...monitLogsQueryOptions(cursor),
        ...options,
      }),
    );

  export async function monitInfo(): Promise<MonitServerInfo> {
    return fetch({
      method: "GET",
      url: `/api/monit/monitInfo`,
    });
  }

  export const monitInfoQueryOptions = () =>
    queryOptions({
      queryKey: ["Monit", "monitInfo"],
      queryFn: () => monitInfo(),
    });

  export const useMonitInfo = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...monitInfoQueryOptions(),
        ...options,
      }),
    );

  export async function monitStats(): Promise<MonitStats> {
    return fetch({
      method: "GET",
      url: `/api/monit/monitStats`,
    });
  }

  export const monitStatsQueryOptions = () =>
    queryOptions({
      queryKey: ["Monit", "monitStats"],
      queryFn: () => monitStats(),
    });

  export const useMonitStats = (options?: { enabled?: boolean }) =>
    useRefreshable(
      useQuery({
        ...monitStatsQueryOptions(),
        ...options,
      }),
    );
}

// AsyncIdConfig: RequestLog
export const RequestLogAsyncIdConfig: AsyncIdConfig<
  RequestLogSubsetKey,
  RequestLogSubsetMapping,
  RequestLogListParams
> = {
  placeholderKey: "entity.RequestLog",
  useList: RequestLogService.useRequestLogs,
  useListInfinite: RequestLogService.useRequestLogsInfinite,
};

// AsyncIdConfig: RequestLogStep
export const RequestLogStepAsyncIdConfig: AsyncIdConfig<
  RequestLogStepSubsetKey,
  RequestLogStepSubsetMapping,
  RequestLogStepListParams
> = {
  placeholderKey: "entity.RequestLogStep",
  useList: RequestLogStepService.useRequestLogSteps,
  useListInfinite: RequestLogStepService.useRequestLogStepsInfinite,
};

// AsyncIdConfig: Setting
export const SettingAsyncIdConfig: AsyncIdConfig<
  SettingSubsetKey,
  SettingSubsetMapping,
  SettingListParams
> = {
  placeholderKey: "entity.Setting",
  useList: SettingService.useSettings,
  useListInfinite: SettingService.useSettingsInfinite,
};

// AsyncIdConfig: Token
export const TokenAsyncIdConfig: AsyncIdConfig<
  TokenSubsetKey,
  TokenSubsetMapping,
  TokenListParams
> = {
  placeholderKey: "entity.Token",
  useList: TokenService.useTokens,
  useListInfinite: TokenService.useTokensInfinite,
};

// AsyncIdConfig: TokenLease
export const TokenLeaseAsyncIdConfig: AsyncIdConfig<
  TokenLeaseSubsetKey,
  TokenLeaseSubsetMapping,
  TokenLeaseListParams
> = {
  placeholderKey: "entity.TokenLease",
  useList: TokenLeaseService.useTokenLeases,
  useListInfinite: TokenLeaseService.useTokenLeasesInfinite,
};
