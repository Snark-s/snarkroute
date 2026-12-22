import type { QueueTask } from "./tasksModel";
import { dispatchNeedsReconciliation } from "./tasksModel";

export function guide(t: QueueTask) {
  const d = t.handoff?.dispatches?.at(-1);
  const state = t.state;
  const line = (kind:string,label:string,hint:string) => ({kind,label,hint});
  if(state==="verified") return line("done","Готово",t.result?.summary || "Открой результат и список изменений.");
  if(state==="cancelled") return line("idle","Отменено","Запуск отменён.");
  if(state==="unknown_outcome" || dispatchNeedsReconciliation(t)) return line("unknown","Запуск не подтверждён","Не отправляй повторно. Проверь последнюю попытку в журнале.");
  if(state==="paused" && t.attempts?.length && !t.result?.changedFiles?.length && /CreateProcessAsUserW|Windows error 1920/i.test(t.result?.summary??""))
    return line("bad","Исполнитель не смог начать работу","По отчёту исполнителя Windows не запустила командную оболочку. Проверь доступ к рабочей папке. Изменений в отчёте нет.");
  if(state==="paused" && !t.pauseRequestedAt && t.spec.dispatch==="manual" && !t.clientBound && d?.state!=="scheduled" && t.handoffStatus?.code!=="scheduled"
    && (t.needsProof ?? /independentEvidence|независим.{0,15}доказательств|Нет независимых проверок/i.test(t.reason+" "+(t.reviews?.at(-1)?.reason??"")))) {
    return t.attempts?.length ? line("proof","Проверка не настроена","Исполнитель остановился. Повторять работу не нужно. Открой проверку сохранённого результата.")
      : line("plan","Сначала настрой проверку","Отправка заблокирована. Укажи, как проверить будущий результат.");
  }
  if(state==="blocked") return line("ask","Нужно твоё решение",t.reason || t.nextStep || "Открой вопрос у Секретаря.");
  if(state==="running") {
    if(t.spec.dispatch==="manual" && !d?.acceptedAt && t.handoffStatus?.code!=="running") return line("waiting","Ждём подтверждения","Повторно отправлять не нужно.");
    const review=t.reviews?.at(-1), start=t.attempts?.at(-1)?.startedAt;
    if(t.spec.dispatch==="auto" && review?.decision==="continue" && review.at && start && Date.parse(start)>Date.parse(review.at))
      return line("active","Исправляется автоматически","Агент продолжил работу после проверки. Дождись результата.");
    return line("active","Выполняется","Можешь заниматься своими делами.");
  }
  if(state==="awaiting_verification") return line("check","Ожидает проверки","Дождись заключения Приёмщика.");
  if(t.pauseRequestedAt) return line("pause","На паузе","Продолжи в карточке, когда будешь готов.");
  if(d?.state==="scheduled" || t.handoffStatus?.code==="scheduled" || ["queued","waiting_window","waiting_executor","waiting_resources"].includes(state)){
    if(t.clientBound) return line("waiting","Ждёт исполнителя","Проверь связь с агентом в карточке.");
    return line("queue","Ждёт очереди","Повторно отправлять не нужно. "+(t.reason || "Запуск после проверки условий."));
  }
  if(state==="failed" || (state==="paused" && ["failed","refused"].includes(d?.state ?? ""))) return line("bad","Не удалось выполнить", t.reason?.includes("Перед новым запуском") ? t.reason : (t.reason || "Причина в журнале.")+" Проверь результат перед повтором.");
  if(state==="paused" && d?.state==="finished") return line("pause","Результат не принят","Попытка завершена. Сверь результат с требованиями до повторного запуска.");
  if(state==="paused" && t.spec.dispatch==="manual" && !t.clientBound && !d && t.needsProof===undefined && !t.attempts?.length) return line("unstarted","Не запускалась","Открой условия запуска, чтобы проверить требования и доступность исполнителя.");
  if(state==="paused" && t.spec.dispatch==="manual" && !t.clientBound && !d) return line("ready","Можно выбрать исполнителя","Проверь модель и лимиты перед отправкой.");
  if(state==="paused") return line("pause","На паузе",t.reason || "Открой карточку, чтобы проверить причину.");
  return line("idle","Проверь состояние",t.reason || "Открой журнал.");
}

export function boardMessage(x:{complete:boolean;running:number;checking:number;unknown:number;queue:number;proof:number;plans:number;reviews:number;questions:number;ready:number;held:number}) {
  if (!x.complete) return "Список задач загружен не полностью. Счётчики предварительные.";
  const status=x.running ? "Выполняется задач · "+x.running+"." : x.checking ? "Идёт проверка результатов." : x.queue ? "Очередь ждёт запуска." : "Сейчас ничего не выполняется.";
  if(x.unknown) return status+" Есть неподтверждённый запуск. Проверь журнал перед повтором.";
  if(x.proof) return status+" Без проверки на паузе · "+x.proof+". Открой проверку сохранённых результатов.";
  if(x.reviews) return status+" Открой результат и реши, принять его или вернуть на доработку.";
  if(x.questions) return status+" Есть вопросы для тебя.";
  if(x.plans) return status+" Перед запуском настрой проверку результата.";
  if(x.running||x.checking||x.queue) return status+" Повторно отправлять задачи не нужно.";
  return status+(x.ready?" Можно проверить условия запуска.":x.held?" Есть задачи на паузе.":"");
}
