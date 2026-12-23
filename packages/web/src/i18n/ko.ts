/**
 * @generated
 * API에서 동기화된 파일입니다. 직접 수정하지 마세요.
 */

import { josa } from "../services/sonamu.shared";

/**
 * Project KO Dictionary
 */
export default {
  "common.all": "전체",
  "common.backToList": "목록으로",
  "common.cancel": "취소",
  "common.close": "닫기",
  "common.confirm": "확인",
  "common.create": "생성",
  "common.createdAt": "등록",
  "common.delete": "삭제",
  "common.edit": "수정",
  "common.login": "로그인",
  "common.logout": "로그아웃",
  "common.manage": "관리",
  "common.results": (count: number) => `${count}개 결과`,
  "common.save": "저장",
  "common.search": "검색",
  "common.searchPlaceholder": "검색...",
  "common.searchType": "검색 유형",
  "common.sort": "정렬",
  "confirm.delete": "정말 삭제하시겠습니까?",
  "confirm.save": "저장하시겠습니까?",
  "dashboard.adminMenu": "관리 메뉴",
  "dashboard.createdAt": "가입일",
  "dashboard.email": "이메일",
  "dashboard.loginRequired": "로그인이 필요합니다.",
  "dashboard.name": "이름",
  "dashboard.role": "역할",
  "dashboard.title": "관리자 대시보드",
  "dashboard.welcome": "환영합니다!",
  "delete.confirm.description": "이 작업은 취소할 수 없습니다. 항목이 영구적으로 삭제됩니다.",
  "delete.confirm.title": "정말 삭제하시겠습니까?",
  "entity.create": (name: string) => `${name} 생성`,
  "entity.edit": (name: string, id: number) => `${name} 수정 (#${id})`,
  "entity.list": (name: string) => `${name} 목록`,
  "entity.listManage": (name: string) => `${name} 목록 관리`,
  "error.alreadyProcessed": "이미 처리되었습니다",
  "error.badRequest": "잘못된 요청입니다",
  // Upstream and validation messages that are shown to the caller verbatim in every locale.
  "error.detail": (detail: string) => detail,
  "error.duplicateRow": "중복된 데이터입니다",
  "error.entityNotFound": (name: string, id: number | string) => `존재하지 않는 ${name} ID ${id}`,
  "error.forbidden": "권한이 없습니다",
  "error.internalServerError": "서버 오류가 발생했습니다",
  "error.notFound": "찾을 수 없습니다",
  "error.serviceUnavailable": "서비스를 사용할 수 없습니다",
  "setting.invalidValue": (reason: string) => `설정 값이 올바르지 않습니다: ${reason}`,
  "setting.unknownKey": (key: string) => `알 수 없는 설정 키 ${key}`,
  "qgrid.dispatcherFailed": (provider: string) => `${provider} dispatcher 초기화에 실패했습니다`,
  "qgrid.dispatcherStarting": (provider: string) =>
    `${provider} dispatcher 기동 중입니다. 잠시 후 다시 시도해주세요`,
  "qgrid.grokCapabilityUnavailable": (detail: string) =>
    `Grok 기능을 사용할 수 없습니다: ${detail}`,
  "qgrid.antigravityImageCapacity":
    "Google의 이미지 모델 용량이 일시적으로 부족합니다. 잠시 후 다시 시도해주세요",
  "qgrid.grokCapacity": "모든 Grok 토큰이 동시 요청 한도에 도달했습니다. 잠시 후 다시 시도해주세요",
  "qgrid.grokContentPolicy": (detail: string) =>
    `콘텐츠 정책 위반으로 Grok 생성이 차단되었습니다: ${detail}`,
  "qgrid.grokInvalidRequest": (detail: string) => `잘못된 Grok 요청입니다: ${detail}`,
  "qgrid.openaiVoiceInvalidRequest": (detail: string) => `잘못된 OpenAI 음성 요청입니다: ${detail}`,
  "qgrid.grokLoginFailed": (detail: string) => `Grok 로그인에 실패했습니다: ${detail}`,
  "qgrid.grokNotOAuthToken": "Grok 로그인 결과가 xAI OAuth 토큰이 아닙니다",
  "qgrid.grokNoWorkers": (detail: string) => `사용 가능한 Grok 토큰이 없습니다: ${detail}`,
  "qgrid.grokRateLimited": (retryAfterSec: number) =>
    `모든 Grok 토큰이 요청 한도에 걸렸습니다. ${retryAfterSec}초 후 다시 시도해주세요`,
  "qgrid.openaiRateLimited": (detail: string) => `OpenAI 요청 한도에 걸렸습니다: ${detail}`,
  "qgrid.grokOnDemandExcluded": (tokens: string) =>
    `xAI에서 on-demand 과금이 켜져 있어 모든 Grok 토큰이 제외되었습니다: ${tokens}. on-demand 과금을 끄거나 다른 계정을 추가해주세요`,
  "qgrid.grokZdrVideoUnavailable": (tokens: string) =>
    `Zero Data Retention이 켜져 있어 Grok 비디오를 사용할 수 없습니다: ${tokens}. xAI에서 data-retention opt-out을 끄거나 ZDR이 아닌 계정을 사용해주세요`,
  "qgrid.invalidInput": (detail: string) => `qgrid: 잘못된 입력입니다: ${detail}`,
  "qgrid.requestBodyTooLarge": (limitMiB: number) =>
    `요청 본문이 ${limitMiB} MiB 제한을 초과했습니다`,
  "qgrid.videoJobNotFound": "비디오 작업을 찾을 수 없습니다",
  "error.unauthorized": "인증이 필요합니다",
  "error.unknownSearchField": (field: string) => `구현되지 않은 검색 필드 ${field}`,
  notFound: (name: string, id: number) => `존재하지 않는 ${name} ID ${id}`,
  "validation.email": "올바른 이메일 형식이 아닙니다",
  "validation.maxLength": (field: string, max: number) =>
    `${field}${josa(field, "은는")} 최대 ${max}자까지 입력할 수 있습니다`,
  "validation.minLength": (field: string, min: number) =>
    `${field}${josa(field, "은는")} 최소 ${min}자 이상이어야 합니다`,
  "validation.required": (field: string) => `${josa(field, "은는")} 필수입니다`,
  "validation.url": "올바른 URL 형식이 아닙니다",
} as const;
