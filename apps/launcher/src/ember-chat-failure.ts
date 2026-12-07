import { parseEmberCreditRefusal } from "./ember-finance";

export type EmberChatFailure = {
  kind: "no_charge" | "unknown" | "login" | "not_sent" | "invalid_request" | "insufficient_credit" | "gateway_deficit";
  title: string;
  description: string;
  chargeStatus: string;
  canRetry: boolean;
  technicalDetails: string;
};

/**
 * Retry is allowed only for the explicit no-charge rejection currently returned
 * by the Ember inference gateway. Timeouts, transport errors and other rejects
 * never establish that the request or the charge did not happen.
 */
export function classifyEmberChatFailure(error: unknown, loginRequired = false): EmberChatFailure {
  const technicalDetails = (error instanceof Error ? error.message : String(error)).slice(0, 1600);
  if (loginRequired) {
    return {
      kind: "login",
      title: "Нужен вход владельца",
      description: "Мастерская не приняла запрос без авторизации. Войди как владелец и отправь его заново.",
      chargeStatus: "Запрос не отправлен в Ember",
      canRetry: false,
      technicalDetails,
    };
  }

  // This exact error is raised locally before the paid inference MCP call.
  // Never ask the owner to accept a double-charge risk for it.
  if (/^(?:Error:\s*)?ERROR:\s*Prompt\/token cap exceeded\s*$/i.test(technicalDetails)) {
    return {
      kind: "invalid_request",
      title: "Локальный клиент отклонил параметры",
      description: "Запрос не отправлялся в Ember. Проверь длину текста и лимит токенов. Если значения соответствуют настройкам интерфейса, версия Python-клиента устарела.",
      chargeStatus: "Не списано: запрос не отправлен",
      canRetry: false,
      technicalDetails,
    };
  }

  // This exact error comes from the local consumer's model-availability
  // check, before it invokes the paid inference MCP tool.
  if (/^(?:Error:\s*)?ERROR:\s*Selected model is not available\s*$/i.test(technicalDetails)) {
    return {
      kind: "not_sent",
      title: "Выбранная модель сейчас недоступна",
      description: "Клиент остановил запрос ещё до обращения к инференсу Ember. Обнови список моделей и выбери доступную.",
      chargeStatus: "Не списано: запрос не отправлен",
      canRetry: false,
      technicalDetails,
    };
  }

  // The gateway refused before freezing a fee hold. Do not call this an
  // uncertain inference outcome or ask for a double-spend override.
  const credit = parseEmberCreditRefusal(technicalDetails);
  if (credit) {
    const {required, available} = credit;
    const shortage = required - available;
    if (available < 0) {
      return {
        kind: "gateway_deficit",
        title: "Шлюз сообщил отрицательный кредит",
        description: `Ember отклонил запрос до резервирования: доступно ${available} sub, требуется ${required} sub (разница ${shortage} sub). Отрицательное значение передал сам шлюз, но причина неизвестна. Не пополняй счёт автоматически: сначала нужно сверить предыдущий перевод и расчёты шлюза.`,
        chargeStatus: "Не списано за эту попытку: отказ до резервирования",
        canRetry: false,
        technicalDetails,
      };
    }
    return {
      kind: "insufficient_credit",
      title: "Недостаточно Spark на шлюзе",
      description: `Шлюз отклонил запрос до резервирования платы. Доступно ${available} sub, нужно зарезервировать ${required} sub, не хватает ${shortage} sub. Проверь ранее внесённые средства перед новым пополнением.`,
      chargeStatus: "Не списано: запрос отклонён до резервирования",
      canRetry: false,
      technicalDetails,
    };
  }

  const confirmedNoCharge =
    /\bEmber rejected:\s*The inference service is briefly unavailable\.\s*Nothing was charged(?:[\s.,;!—–-]|$)/i.test(technicalDetails);
  if (confirmedNoCharge) {
    return {
      kind: "no_charge",
      title: "Ember временно недоступен",
      description: "Сервис инференса временно недоступен. Ember подтвердил, что этот запрос не был выполнен и списания не произошло. Можно повторить его позже.",
      chargeStatus: "Не списано, подтверждено Ember",
      canRetry: true,
      technicalDetails,
    };
  }
  return {
    kind: "unknown",
    title: "Исход запроса не подтверждён",
    description: "Не удалось подтвердить результат. Запрос мог дойти до сети, а ответ потеряться. Автоматический повтор запрещён. Если решишь отправить его ещё раз, понадобится отдельное подтверждение риска повторного списания.",
    chargeStatus: "Неизвестно",
    canRetry: false,
    technicalDetails,
  };
}

/** Safe to retry only the same request explicitly rejected before charging. */
export function canResumeAfterTopup(failure: EmberChatFailure | null, failedSignature: string | null, currentSignature: string, consented: boolean): boolean {
  return failure?.kind === "insufficient_credit" && !!failedSignature && failedSignature === currentSignature && consented;
}
