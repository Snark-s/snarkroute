import { useId, useState } from "react";

type Option = { kind: "existing_work" | "new_concept"; work_id?: string | null; title: string; section?: string; why?: string; doubts?: string };
export type RabbitAdvice = { state: "asks" | "decided" | "failed"; options?: Option[]; advice?: string; question?: string; error?: string; choice?: { option?: number; title?: string; text?: string; at: string } };

/** The rabbit's question about the work: his options with doubts, the owner's own words, and nothing is written before the answer. */
export function RabbitAdvicePanel({ advice, busy, onDecide, onAsk }: { advice: RabbitAdvice; busy: boolean; onDecide: (answer: { option?: number; text?: string }) => void; onAsk: () => void }) {
  const [picked, setPicked] = useState<number>(), [text, setText] = useState(""), name = useId();
  if (advice.state === "failed") return <p className="rabbitGaps">Посоветоваться не вышло: {advice.error} <button type="button" disabled={busy} onClick={onAsk}>Спросить ещё раз</button></p>;
  if (advice.state === "decided") return <p>Твоё решение: {[advice.choice?.title ? `«${advice.choice.title}»` : "", advice.choice?.text].filter(Boolean).join(" · ")} <button type="button" disabled={busy} onClick={onAsk}>Выбрать другую работу</button></p>;
  return <form className="rabbitAdvice" onSubmit={event => { event.preventDefault(); onDecide({ ...(picked === undefined ? {} : { option: picked }), ...(text.trim() ? { text: text.trim() } : {}) }); }}>
    <strong>{advice.question || "Какую работу подаём?"}</strong>
    {advice.advice ? <p>{advice.advice}</p> : null}
    <div role="radiogroup" aria-label="Варианты">{(advice.options ?? []).map((option, index) => <label key={index} className="rabbitOption">
      <input type="radio" name={name} checked={picked === index} disabled={busy} onChange={() => setPicked(index)} />
      <span><b>{option.title}</b>{option.kind === "new_concept" ? " · новая концепция" : ""}{option.section ? ` · ${option.section}` : ""}
        {option.why ? <small>{option.why}</small> : null}{option.doubts ? <small className="rabbitGaps">Сомнения: {option.doubts}</small> : null}</span></label>)}</div>
    <label className="rabbitOwn"><span>Другая работа или пожелания</span><textarea rows={2} maxLength={2000} value={text} disabled={busy} onChange={event => setText(event.target.value)} /></label>
    <div className="rabbitModelSave"><button type="submit" disabled={busy || (picked === undefined && !text.trim())}>Писать заявку</button>
      {picked !== undefined ? <button type="button" disabled={busy} onClick={() => setPicked(undefined)}>Снять выбор</button> : null}<small>До твоего ответа ничего не пишется.</small></div>
  </form>;
}
