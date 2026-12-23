# Доказательства попытки 7: содержимое проверок и продуктового кода

Файл собран скриптом `scripts/evidence-quote-443c5930-7.cjs` прямо из рабочего дерева: это буквальный текст,
а не пересказ. Вывод фактических прогонов — в `reports/evidence-443c5930-7/*.txt`.

## Тесты очереди на сервере (весь блок D-28 «В очередь»)

`apps/server/src/agent-ops/handoff.test.ts:569-828`

```ts
569	describe("D-28 «В очередь»: сохранённая авторизация и безопасная граница запуска", () => {
570	  const second = (h: Awaited<ReturnType<typeof harness>>, title: string) =>
571	    h.service.submit(h.agent, { ...spec(join(h.dir, title)), workspace: undefined, title, handoff: { card: { title }, prompt: "p" } }).then(result => result.task);
572	
573	  it("рекомендация — бесплатное детерминированное чтение router/ladder и живого каталога, исполнителя не трогает", async () => {
574	    const h = await harness();
575	    try {
576	      const { task } = await h.service.submit(h.agent, spec(h.work));
577	      const first = await h.advanced.recommend(task.id, h.owner);
578	      const again = await h.advanced.recommend(task.id, h.owner);
579	      // Same inputs, same advice: no model is asked, nothing is random.
580	      expect(again).toEqual(first);
581	      expect(first.candidates.map(item => item.executor)).toEqual(h.service.rank(task).map(route => route.executorId).filter(id => id !== "local_route"));
582	      expect(first.recommended).toMatchObject({ executor: "codex_cli", available: true });
583	      expect(first.recommended!.quota).toBeDefined();
584	      expect(first.reason).toContain("журнала");
585	      expect(first.nextCandidate?.executor).toBe("claude_code");
586	      // Advice is not a dispatch: no executor call, no authorization, no state change.
587	      expect(h.calls).toHaveLength(0);
588	      expect(h.codex.run).not.toHaveBeenCalled();
589	      expect(h.claude.run).not.toHaveBeenCalled();
590	      expect(task.handoff?.dispatches ?? []).toHaveLength(0);
591	      expect(task.state).toBe("paused");
592	    } finally { await h.close(); }
593	  });
594	
595	  it("рекомендация не выдумывает готовность: отключённый уходит из списка, исчерпанная квота — к следующему кандидату", async () => {
596	    const h = await harness();
597	    try {
598	      const { task } = await h.service.submit(h.agent, spec(h.work));
599	      await h.advanced.executors.change("disable", "codex_cli");
600	      const withoutCodex = await h.advanced.recommend(task.id, h.owner, true);
601	      expect(withoutCodex.candidates.some(item => item.executor === "codex_cli")).toBe(false);
602	      expect(withoutCodex.recommended?.executor).toBe("claude_code");
603	      h.ledger.recordQuotaReport("claude_code", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
604	      const nobody = await h.advanced.recommend(task.id, h.owner, true);
605	      expect(nobody.recommended).toBeUndefined();
606	      expect(nobody.reason).toContain("сейчас никого");
607	      expect(nobody.candidates.find(item => item.executor === "claude_code")).toMatchObject({ available: false });
608	      expect(nobody.candidates.find(item => item.executor === "claude_code")!.quota!.exhausted).toBe(true);
609	      expect(h.calls).toHaveLength(0);
610	    } finally { await h.close(); }
611	  });
612	
613	  it("очередь хранит ровно выбранное: версию промпта, папку, изоляцию, права, модель и усилие — и доносит их до старта", async () => {
614	    const h = await harness();
615	    try {
616	      const { task } = await h.service.submit(h.agent, spec(h.work));
617	      const workspace = join(h.dir, "queued-space");
618	      await mkdir(workspace, { recursive: true });
619	      const { dispatch } = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "medium", requestKey: "queue-keep-1", mode: "queue",
620	        prompt: "ПРОМПТ ОЧЕРЕДИ v7", workspace, isolation: "shared", permissions: { shell: "tests" }, timeoutMinutes: 45 });
621	      const version = task.handoff!.prompts.at(-1)!;
622	      expect(version.text).toBe("ПРОМПТ ОЧЕРЕДИ v7");
623	      expect(dispatch).toMatchObject({ state: "scheduled", deferred: true, executor: "claude_code", model: "opus", effort: "medium",
624	        promptVersion: version.n, workspace, isolation: "shared", timeoutMinutes: 45, permissions: { shell: "tests" } });
625	      // The saved authorization is what actually runs: no silent substitution between the click and the start.
626	      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
627	      expect(h.calls[0]).toMatchObject({ model: "opus", effort: "medium", workdir: workspace });
628	      expect(h.calls[0]!.prompt).toContain("ПРОМПТ ОЧЕРЕДИ v7");
629	      expect(h.claude.run).toHaveBeenCalledTimes(1);
630	      expect(h.codex.run).not.toHaveBeenCalled();
631	      expect(task.handoff!.dispatches).toHaveLength(1);
632	    } finally { await h.close(); }
633	  }, 45_000);
634	
635	  it("немедленная отправка по-прежнему отказывает при занятом исполнителе, а «В очередь» ждёт и стартует сама", async () => {
636	    const h = await harness({ holdRun: true });
637	    try {
638	      const { task } = await h.service.submit(h.agent, spec(h.work));
639	      const other = await second(h, "Вторая");
640	      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "busy-now-1" });
641	      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 20_000 });
642	      // D-28 unchanged: the immediate button still refuses with the exact reason.
643	      await expect(h.advanced.dispatch(other.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "busy-now-2" })).rejects.toThrow(/занят/);
644	      const queued = await h.advanced.dispatch(other.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "busy-queue-1", mode: "queue" });
645	      expect(queued.dispatch.state).toBe("scheduled");
646	      await vi.waitFor(() => expect(h.service.handoffView(other).queue!.reason).toMatch(/занят|принимает задачу/), { timeout: 20_000 });
647	      expect(h.service.handoffView(other).queue).toMatchObject({ position: 1, total: 1, safeNow: false });
648	      expect(h.calls).toHaveLength(1);
649	      // The precheck runs again at the safe boundary, and only then does the executor start.
650	      h.release();
651	      await vi.waitFor(() => expect(h.calls).toHaveLength(2), { timeout: 20_000 });
652	      expect(h.calls[1]).toMatchObject({ model: "opus" });
653	      // The refused immediate click authorized nothing; the queued one ran exactly one attempt of the chosen model.
654	      expect(other.handoff!.dispatches.filter(item => item.requestKey === "busy-now-2")).toHaveLength(0);
655	      expect(other.handoff!.dispatches.filter(item => item.requestKey === "busy-queue-1")).toHaveLength(1);
656	      expect(other.handoff!.dispatches.filter(item => item.attemptN !== undefined)).toHaveLength(1);
657	    } finally { await h.close(); }
658	  }, 45_000);
659	
660	  it("тот же requestKey ставит в очередь один раз и не подменяет сохранённую модель", async () => {
661	    const h = await harness({ holdRun: true });
662	    try {
663	      const { task } = await h.service.submit(h.agent, spec(h.work));
664	      const first = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "queue-once-1", mode: "queue" });
665	      const repeat = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", effort: "low", requestKey: "queue-once-1", mode: "queue" });
666	      expect(repeat.deduplicated).toBe(true);
667	      expect(repeat.dispatch.id).toBe(first.dispatch.id);
668	      expect(repeat.dispatch).toMatchObject({ model: "opus", effort: "high" });
669	      expect(task.handoff!.dispatches).toHaveLength(1);
670	      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
671	      expect(h.calls[0]).toMatchObject({ model: "opus", effort: "high" });
672	      // One authorization is one attempt: the queue does not retry it by itself.
673	      await new Promise(resolve => setTimeout(resolve, 200));
674	      expect(h.calls).toHaveLength(1);
675	    } finally { await h.close(); }
676	  }, 45_000);
677	
678	  it("две задачи в одной папке не идут параллельно: ждёт существующая блокировка рабочей копии", async () => {
679	    const h = await harness({ holdRun: true });
680	    try {
681	      const { task } = await h.service.submit(h.agent, spec(h.work));
682	      const sameFolder = (await h.service.submit(h.agent, { ...spec(h.work), title: "Та же папка", allowDuplicate: true, handoff: { card: { title: "Та же папка" }, prompt: "p" } })).task;
683	      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "lock-now-1" });
684	      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
685	      await h.advanced.dispatch(sameFolder.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "lock-queue-1", mode: "queue" });
686	      await vi.waitFor(() => expect(h.service.handoffView(sameFolder).queue!.reason).toMatch(/Рабочая папка занята задачей/), { timeout: 20_000 });
687	      expect(h.service.handoffView(sameFolder).queue!.reason).toContain(task.id);
688	      expect(h.calls).toHaveLength(1);
689	      h.release();
690	      await vi.waitFor(() => expect(h.calls).toHaveLength(2), { timeout: 20_000 });
691	      expect(h.calls[1]).toMatchObject({ model: "gpt-x" });
692	    } finally { await h.close(); }
693	  }, 45_000);
694	
695	  it("порядок задаёт владелец: приоритет важнее времени ожидания, пауза держит очередь, отмена снимает её без запуска", async () => {
696	    const h = await harness();
697	    try {
698	      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
699	      const early = (await h.service.submit(h.agent, { ...spec(join(h.dir, "early")), workspace: undefined, title: "Раньше", priority: 10, allowDuplicate: true, handoff: { card: { title: "Раньше" }, prompt: "p" } })).task;
700	      const important = (await h.service.submit(h.agent, { ...spec(join(h.dir, "important")), workspace: undefined, title: "Важнее", priority: 70, allowDuplicate: true, handoff: { card: { title: "Важнее" }, prompt: "p" } })).task;
701	      await h.advanced.dispatch(early.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "order-early-1", mode: "queue" });
702	      await h.advanced.dispatch(important.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "order-important-1", mode: "queue" });
703	      // The later but more important task is first in line: waiting time does not overtake the owner's order.
704	      await vi.waitFor(() => expect(h.service.handoffView(important).queue).toMatchObject({ position: 1, total: 2, priority: 70 }), { timeout: 20_000 });
705	      expect(h.service.handoffView(early).queue).toMatchObject({ position: 2, total: 2, priority: 10 });
706	      expect(h.service.handoffView(early).queue!.reason).toMatch(/квота исчерпана/);
707	      expect(h.calls).toHaveLength(0);
708	      await h.service.pause(important.id, h.owner);
709	      expect(h.service.handoffView(important).queue!.reason).toBe("Поставлена на паузу владельцем.");
710	      await h.service.cancel(early.id, h.owner, "Больше не нужна");
711	      expect(early.state).toBe("cancelled");
712	      expect(early.handoff!.dispatches[0]!.attemptN).toBeUndefined();
713	      expect(h.calls).toHaveLength(0);
714	    } finally { await h.close(); }
715	  });
716	
717	  it("исчерпанная квота держит очередь с точной причиной и сама отпускает её, когда журнал сообщает остаток", async () => {
718	    const h = await harness();
719	    try {
720	      const { task } = await h.service.submit(h.agent, spec(h.work));
721	      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
722	      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "low", requestKey: "quota-queue-1", mode: "queue" });
723	      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: .*квота исчерпана \(5 часов\)/), { timeout: 20_000 });
724	      expect(h.calls).toHaveLength(0);
725	      expect(task.handoff!.dispatches[0]!.state).toBe("scheduled");
726	      // The queue re-reads the same ledger instead of guessing: room appears, the authorization starts once.
727	      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 10 }] });
728	      h.service.kick();
729	      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
730	      expect(h.calls[0]).toMatchObject({ model: "gpt-x", effort: "low" });
731	    } finally { await h.close(); }
732	  }, 45_000);
733	
734	  it("постоянный отказ не ждут вечно: через два часа одного и того же препятствия решает владелец", async () => {
735	    const h = await harness();
736	    try {
737	      const { task } = await h.service.submit(h.agent, spec(h.work));
738	      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
739	      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "escalate-1", mode: "queue" });
740	      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: .*квота исчерпана/), { timeout: 20_000 });
741	      // Two hours of the very same obstacle: the queue stops guessing and asks the owner instead of retrying forever.
742	      task.handoff!.dispatches[0]!.waitingSince = new Date(Date.now() - 2 * 60 * 60_000 - 1_000).toISOString();
743	      task.nextAttemptAt = undefined;
744	      h.service.kick();
745	      await vi.waitFor(() => expect(task.state).toBe("blocked"), { timeout: 20_000 });
746	      expect(task.ownerReason).toBe("owner_decision");
747	      expect(task.reason).toMatch(/codex_cli · gpt-x не может начаться уже 1[12][0-9] мин/);
748	      expect(task.reason).toMatch(/квота исчерпана/);
749	      expect(task.reason).toMatch(/Выберите другого исполнителя или модель, отложите или отмените/);
750	      // Still exactly nothing sent: the saved choice is untouched and the executor was never called.
751	      expect(h.calls).toHaveLength(0);
752	      expect(task.handoff!.dispatches[0]).toMatchObject({ state: "scheduled", executor: "codex_cli", model: "gpt-x", deferred: true });
753	    } finally { await h.close(); }
754	  }, 45_000);
755	
756	  it("режим «Компьютер свободен» держит очередь, пока компьютер нужен владельцу", async () => {
757	    const h = await harness();
758	    try {
759	      const { task } = await h.service.submit(h.agent, { ...spec(h.work), runWhen: "computer_free" });
760	      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "mode-queue-1", mode: "queue" });
761	      await vi.waitFor(() => expect(task.reason).toContain("включится режим «Компьютер свободен»"), { timeout: 20_000 });
762	      expect(h.calls).toHaveLength(0);
763	      expect(h.service.handoffView(task).runWhen).toBe("computer_free");
764	    } finally { await h.close(); }
765	  });
766	
767	  it("HTTP принимает оба режима одного тела запроса и не угадывает недостающее", () => {
768	    const base = { executor: "claude_code", model: "opus", effort: "medium", requestKey: "owner:t-1:abc12345" };
769	    // «Запустить сейчас» is the default: a body without mode is never silently queued.
770	    expect(parseDispatchRequest({ ...base })).toMatchObject({ mode: "now", executor: "claude_code", model: "opus", effort: "medium" });
771	    expect(parseDispatchRequest({ ...base, mode: "queue", isolation: "worktree", workspace: "Y:\\Процесс\\X", timeoutMinutes: 45, permissions: { shell: "tests", network: false } }))
772	      .toMatchObject({ mode: "queue", isolation: "worktree", workspace: "Y:\\Процесс\\X", timeoutMinutes: 45, permissions: { shell: "tests", network: false } });
773	    // An unknown mode is not a queue, and the model is a required explicit choice.
774	    expect(parseDispatchRequest({ ...base, mode: "later" }).mode).toBe("now");
775	    expect(() => parseDispatchRequest({ ...base, model: "" })).toThrow(/модель/);
776	    expect(() => parseDispatchRequest({ executor: "claude_code", model: "opus" })).toThrow(/requestKey/);
777	    expect(parseDispatchRequest({ ...base, mode: "queue", permissions: { shell: "root" } }).permissions).toEqual({});
778	  });
779	
780	  it("состояния владельцу названы явно: можно запустить, в очереди, ожидает, недоступно — и ничего сверх доказанного", () => {
781	    const manual = (patch: Record<string, unknown>) => handoffStatus({ state: "paused", spec: { dispatch: "manual", handoff: { prompt: "p" } }, handoff: { prompts: [], dispatches: [] }, ...patch } as never);
782	    expect(manual({}).label).toBe("Готова к передаче");
783	    expect(manual({ handoff: { prompts: [], dispatches: [{ state: "scheduled" }] } }).label).toBe("В очереди");
784	    expect(manual({ handoff: { prompts: [], dispatches: [{ state: "scheduled" }] }, pauseRequestedAt: "2026-12-21T19:00:00Z" }).label).toBe("Приостановлена");
785	    expect(manual({ state: "blocked" }).label).toBe("Нужно решение владельца");
786	    expect(manual({ state: "unknown_outcome" }).label).toBe("Неизвестный результат");
787	    expect(manual({ state: "awaiting_verification" }).label).toBe("Ожидает проверки");
788	    // A started process without the executor's own receipt is «Отправляется», not «Принята исполнителем».
789	    expect(manual({ state: "running", handoff: { prompts: [], dispatches: [{ state: "running" }] } }).label).toBe("Отправляется");
790	    expect(manual({ state: "running", handoff: { prompts: [], dispatches: [{ state: "running", acceptedAt: "2026-12-21T19:00:00Z" }] } }).label).toBe("Выполняется");
791	    expect(manual({ state: "verified" }).label).toBe("Выполнена");
792	  });
793	
794	  it("очередь не авторизует платный API и исполнителя вне списка продвинутых", async () => {
795	    const h = await harness();
796	    try {
797	      const { task } = await h.service.submit(h.agent, spec(h.work));
798	      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "local_route", model: "gpt-x", requestKey: "queue-local-1", mode: "queue" }))
799	        .rejects.toMatchObject({ code: "NOT_ADVANCED" });
800	      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-off", requestKey: "queue-off-1", mode: "queue" }))
801	        .rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
802	      expect(task.handoff?.dispatches ?? []).toHaveLength(0);
803	      expect(h.calls).toHaveLength(0);
804	    } finally { await h.close(); }
805	  });
806	});
807	
```

## Тесты карточки и кнопок в Мастерской (весь файл)

`apps/launcher/src/dispatchQueueView.test.ts:1-106`

```ts
1	import { createElement } from "react";
2	import { renderToStaticMarkup } from "react-dom/server";
3	import { describe, expect, it } from "vitest";
4	import { QueueNote, RecommendationNote, type Recommendation } from "./AdvancedDispatch";
5	import { availabilityLabel, dispatchAbility, resolveChoice, type AdvancedExecutorView, type QuotaView } from "./advancedDispatchModel";
6	
7	/**
8	 * D-28 clarification of 21.12.2026: what the owner actually sees next to «Запустить сейчас» and «В очередь» —
9	 * the deterministic recommendation with its reason and next candidate, and why a saved authorization still waits.
10	 */
11	const quota: QuotaView = { scope: "plan", state: "reported", windows: [], exhausted: false, resetsAt: null, source: "test", observedAt: null, note: "" };
12	const view = (id: string, patch: Partial<AdvancedExecutorView> = {}): AdvancedExecutorView => ({
13	  id, label: id.toUpperCase(), enabled: true, transport: "CLI", registered: true, connected: true, available: true,
14	  connection: { installed: true, authenticated: true }, busy: { activeRuns: 0, limit: 1, tasks: [] }, quota,
15	  models: [{ id: "m1", label: "M1", efforts: ["low", "high"], defaultEffort: "low", available: true }, { id: "m2", label: "M2", efforts: [], available: true }], ...patch
16	});
17	const advice: Recommendation = {
18	  taskKind: "code_edit", reason: "первый доступный по общему порядку исполнителей, подходит по маршруту. Квота взята из общего журнала.",
19	  recommended: { executor: "codex_cli", label: "Codex CLI", model: "gpt-5.6-luna", effort: "medium", available: true, reason: "подходит по маршруту" },
20	  nextCandidate: { executor: "claude_code", label: "Claude Code", model: "opus", available: false, reason: "квота исчерпана (5 часов)" },
21	  candidates: []
22	};
23	const markup = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element).replace(/<!-- -->/g, "");
24	
25	describe("рекомендация в карточке передачи", () => {
26	  it("показывает исполнителя, модель, уровень усилия, причину и следующего кандидата", () => {
27	    const html = markup(createElement(RecommendationNote, { recommendation: advice, onApply: () => undefined }));
28	    expect(html).toContain("Рекомендую");
29	    expect(html).toContain("Codex CLI · gpt-5.6-luna · medium");
30	    expect(html).toContain("Квота взята из общего журнала");
31	    // The owner sees what happens if the first choice fails, with the exact reason.
32	    expect(html).toContain("Следующий кандидат: Claude Code · opus · квота исчерпана (5 часов)");
33	    expect(html).toContain("Выбрать рекомендацию");
34	  });
35	
36	  it("не выдумывает готовность, когда никто не доступен, и не предлагает кнопку выбора", () => {
37	    const html = markup(createElement(RecommendationNote, { recommendation: { taskKind: "text", reason: "сейчас никого: ни один подходящий исполнитель не доступен.", candidates: [] }, onApply: () => undefined }));
38	    expect(html).toContain("сейчас никого");
39	    expect(html).not.toContain("Выбрать рекомендацию");
40	    expect(markup(createElement(RecommendationNote, { recommendation: undefined, onApply: () => undefined }))).toBe("");
41	  });
42	
43	  it("кнопка «Выбрать рекомендацию» только подставляет поля, а ручной выбор остаётся главным", () => {
44	    const executors = [view("codex_cli"), view("claude_code")];
45	    const applied = resolveChoice({ executor: "claude_code", model: "m2", effort: undefined }, executors);
46	    expect(applied).toEqual({ executor: "claude_code", model: "m2", effort: undefined });
47	    // A later hand pick wins over the applied advice and keeps its own effort.
48	    expect(resolveChoice({ executor: "codex_cli", model: "m1", effort: "high" }, executors)).toEqual({ executor: "codex_cli", model: "m1", effort: "high" });
49	    // An advice that no longer matches the live list never silently becomes another model.
50	    expect(resolveChoice({ executor: "codex_cli", model: "gone", effort: "high" }, executors)).toEqual({ executor: "codex_cli", model: "m1", effort: "low" });
51	  });
52	});
53	
54	describe("ожидание в очереди в карточке передачи", () => {
55	  it("называет позицию в порядке владельца, приоритет и точную причину ожидания", () => {
56	    const html = markup(createElement(QueueNote, { queue: { position: 2, total: 3, priority: 70, reason: "Рабочая папка занята задачей t-20261220-443c5930: два исполнителя не меняют одни файлы одновременно.", safeNow: false }, runWhen: null, dependencies: [] }));
57	    expect(html).toContain("Позиция в очереди: 2 из 3");
58	    expect(html).toContain("приоритет 70");
59	    expect(html).toContain("Рабочая папка занята задачей t-20261220-443c5930");
60	  });
61	
62	  it("отдельно объясняет режим компьютера и зависимости, а без очереди не говорит ничего", () => {
63	    const html = markup(createElement(QueueNote, { queue: null, runWhen: "computer_free", dependencies: ["t-20261220-66a21d23"] }));
64	    expect(html).toContain("начнётся в режиме «Компьютер свободен»");
65	    expect(html).toContain("Зависимости: t-20261220-66a21d23 · старт после принятого результата.");
66	    expect(html).not.toContain("Позиция в очереди");
67	    expect(markup(createElement(QueueNote, { queue: null, runWhen: null, dependencies: [] }))).toBe("");
68	  });
69	});
70	
71	describe("что можно нажать: «Запустить сейчас» и «В очередь»", () => {
72	  const model = { available: true };
73	  it("обычная готовность разрешает оба действия", () => {
74	    expect(dispatchAbility({ owner: true, executor: view("codex_cli"), model })).toEqual({ canSend: true, canQueue: true });
75	  });
76	
77	  it("занятый исполнитель сохраняет прежний отказ немедленной отправки, но очередь принимает авторизацию", () => {
78	    const busy = view("codex_cli", { available: false, blocker: { kind: "busy", reason: "занят другой задачей" } });
79	    expect(dispatchAbility({ owner: true, executor: busy, model })).toEqual({ canSend: false, canQueue: true, reason: "занят другой задачей" });
80	    const quotaOut = view("codex_cli", { available: false, blocker: { kind: "quota", reason: "квота исчерпана (5 часов)" } });
81	    expect(dispatchAbility({ owner: true, executor: quotaOut, model })).toMatchObject({ canSend: false, canQueue: true });
82	  });
83	
84	  it("отключённый исполнитель, отсутствующая передача и недоступная модель не дают даже поставить в очередь", () => {
85	    expect(dispatchAbility({ owner: true, executor: view("codex_cli", { enabled: false }), model })).toMatchObject({ canSend: false, canQueue: false });
86	    expect(dispatchAbility({ owner: true, executor: view("codex_cli", { blocker: { kind: "no_transport", reason: "нет способа передачи" } }), model })).toMatchObject({ canSend: false, canQueue: false });
87	    expect(dispatchAbility({ owner: true, executor: view("codex_cli"), model: { available: false, reason: "снята с обслуживания" } }))
88	      .toMatchObject({ canSend: false, canQueue: false, reason: "Модель недоступна: снята с обслуживания." });
89	  });
90	
91	  it("не владелец, занятая панель, заблокированная задача и неподтверждённое разрешение закрывают обе кнопки", () => {
92	    expect(dispatchAbility({ owner: false, executor: view("codex_cli"), model })).toMatchObject({ canSend: false, canQueue: false });
93	    expect(dispatchAbility({ owner: true, busy: true, executor: view("codex_cli"), model })).toMatchObject({ canSend: false, canQueue: false });
94	    expect(dispatchAbility({ owner: true, blocked: "Неизвестный результат прошлой попытки: сначала сверка.", executor: view("codex_cli"), model }))
95	      .toMatchObject({ canSend: false, canQueue: false, reason: "Неизвестный результат прошлой попытки: сначала сверка." });
96	    expect(dispatchAbility({ owner: true, grantMissing: true, executor: view("freehand_cli"), model })).toMatchObject({ canSend: false, canQueue: false });
97	  });
98	
99	  it("называет доступность одним словом: «Можно запустить», «Ожидает» или «Недоступно»", () => {
100	    expect(availabilityLabel(dispatchAbility({ owner: true, executor: view("codex_cli"), model }))).toBe("Можно запустить");
101	    const busy = view("codex_cli", { available: false, blocker: { kind: "busy", reason: "занят другой задачей" } });
102	    expect(availabilityLabel(dispatchAbility({ owner: true, executor: busy, model }))).toBe("Ожидает");
103	    expect(availabilityLabel(dispatchAbility({ owner: true, executor: view("codex_cli", { enabled: false }), model }))).toBe("Недоступно");
104	    expect(availabilityLabel(dispatchAbility({ owner: true, blocked: "Неизвестный результат прошлой попытки: сначала сверка.", executor: view("codex_cli"), model }))).toBe("Недоступно");
105	  });
106	});
```

## Отличие сохранённой авторизации от паузы владельца

`apps/launcher/src/tasksModel.test.ts:191-215`

```ts
191	  it("tells a saved queue authorization apart from an owner pause and from «Готова к передаче»", () => {
192	    const queued = task("queued", { state: "paused", spec: { dispatch: "manual" }, handoff: { dispatches: [{ state: "scheduled" }] } });
193	    expect(manualStatus(queued)).toBe("В очереди");
194	    expect(manualStatus({ ...queued, pauseRequestedAt: "2026-12-21T19:00:00Z" })).toBe("На паузе");
195	    // A saved authorization is not a started attempt: without it the task is only ready to hand over.
196	    expect(manualStatus({ ...queued, handoff: undefined })).toBe("Готова к передаче");
197	    expect(manualStatus({ ...queued, handoffStatus: { code: "scheduled", label: "В очереди" } })).toBe("В очереди");
198	  });
199	});
200	
201	describe("owner delivery review", () => {
202	  const verified = task("review", { agentId: "owner", reviews: [{ id: "r1", decision: "accept" }] });
203	  it("requires personal review of a checked owner deliverable but not internal or regular work", () => {
204	    expect(needsOwnerReview(verified, "mine")).toBe(true);
205	    expect(needsOwnerReview(verified, "service")).toBe(false);
206	    expect(needsOwnerReview({ ...verified, spec: { dispatch: "manual" } }, "service")).toBe(true);
207	    expect(needsOwnerReview({ ...verified, chain: { parentTaskId: "root" } }, "mine")).toBe(false);
208	    expect(needsOwnerReview({ ...verified, state: "awaiting_verification" }, "mine")).toBe(false);
209	    expect(needsOwnerReview({ ...verified, title: "Ежедневная адресная коммерческая рассылка" }, "mine")).toBe(true);
210	    expect(needsOwnerReview({ ...verified, scheduleJobId: "partner.outreach" }, "mine")).toBe(false);
211	  });
212	  it("acceptance belongs to a specific technical review and does not accept a later result", () => {
213	    const accepted: QueueTask = { ...verified, ownerReviewHistory: [{ reviewId: "r1", at: "", by: "owner", decision: "accept", note: "" }] };
214	    expect(ownerAccepted(accepted)).toBe(true);
215	    expect(needsOwnerReview(accepted, "mine")).toBe(false);
```

## Продуктовый код: ожидание очереди, эскалация, зависимости, папки, busy, квота, RAM/VRAM, режим компьютера

`apps/server/src/agent-ops/tasks.ts:586-652`

```ts
586	
587	  /**
588	   * D-28 clarification: a queued authorization waits with the exact reason and the nearest re-check time, but an
589	   * obstacle that never clears is the owner's decision, not an endless wait: after QUEUE_ESCALATION_MS of the same
590	   * obstacle the task asks him to choose another executor, postpone or cancel. Dependencies and the computer mode
591	   * are not escalated — their cause is already the owner's own plan.
592	   */
593	  private async queueWait(task: AgentTask, dispatch: HandoffDispatch, reason: string, eventType: string,
594	    options: { escalate?: boolean; recheckMs?: number } = {}): Promise<void> {
595	    const text = `В очереди: ${reason}`;
596	    dispatch.waitingSince ??= this.iso();
597	    const waited = this.now() - Date.parse(dispatch.waitingSince);
598	    if (options.escalate !== false && waited >= QUEUE_ESCALATION_MS && task.state !== "blocked") {
599	      await this.block(task, "owner_decision", `Сохранённая отправка ${dispatch.executor} · ${dispatch.model} не может начаться уже ${Math.round(waited / 60_000)} мин: ${reason} Выберите другого исполнителя или модель, отложите или отмените — очередь сама это не решит.`, "handoff_queue_escalated");
600	      return;
601	    }
602	    // Only a refusal at the actual start boundary backs off; an observed obstacle is re-read on the next tick or kick,
603	    // so a freed quota or a released lock starts the saved authorization without an extra half-minute of waiting.
604	    if (options.recheckMs) task.nextAttemptAt = new Date(this.now() + options.recheckMs).toISOString();
605	    if (task.reason !== text) await this.setState(task, "paused", text, eventType, { dispatchId: dispatch.id });
606	  }
607	
608	  /** A queued authorization waits here instead of becoming a failed manual dispatch when a slot is busy. */
609	  private async activateScheduledDispatch(task: AgentTask, dispatch: HandoffDispatch, awaited = new Set<string>()): Promise<void> {
610	    if (task.pauseRequestedAt || task.cancelRequestedAt || task.state === "verified" || task.state === "cancelled") return;
611	    if (task.nextAttemptAt && Date.parse(task.nextAttemptAt) > this.now()) return;
612	    const dependency = task.dependsOn?.find(id => !this.dependencyReady(task, id));
613	    if (dependency) {
614	      await this.queueWait(task, dispatch, this.dependencyReason(dependency), "handoff_wait_dependency", { escalate: false });
615	      return;
616	    }
617	    if (task.spec.runWhen === "computer_free" && (await this.deps.mode()).mode !== "free") {
618	      await this.queueWait(task, dispatch, "начнётся, когда включится режим «Компьютер свободен».", "handoff_wait_mode", { escalate: false });
619	      return;
620	    }
621	    const adapter = this.adapter(dispatch.executor);
622	    const selectionProblem = this.deps.validateManualDispatch
623	      ? await this.deps.validateManualDispatch({ executor: dispatch.executor, model: dispatch.model, effort: dispatch.effort }).catch(error => "Не удалось повторно проверить модель: " + (error instanceof Error ? error.message : String(error)))
624	      : undefined;
625	    if (selectionProblem) {
626	      await this.queueWait(task, dispatch, selectionProblem, "handoff_wait_model");
627	      return;
628	    }
629	    // The slot counter sees only started attempts. Releasing two tasks at once made the second one lose the slot and
630	    // step back for 30 seconds, and a less important task overtook it.
631	    const starting = [...this.tasks.values()].find(other => other !== task && ["queued", "waiting_executor", "waiting_resources"].includes(other.state)
632	      && activeDispatch(other)?.executor === dispatch.executor && activeDispatch(other)?.state === "sending" && activeDispatch(other)?.attemptN === undefined);
633	    const availability = this.deps.ledger.ownerAvailability(dispatch.executor);
634	    const blocked = starting ? `исполнитель сейчас принимает задачу «${starting.title}».`
635	      : awaited.has(dispatch.executor) ? "этого исполнителя раньше ждёт более важная задача."
636	        : this.dispatchPrecheck(task, dispatch.executor, task.workdir);
637	    if (starting || !availability.usable && availability.kind === "busy") awaited.add(dispatch.executor);
638	    if (blocked || !adapter) {
639	      await this.queueWait(task, dispatch, blocked ?? `Исполнитель ${dispatch.executor} больше недоступен в каталоге.`, "handoff_wait_safe_moment");
640	      return;
641	    }
642	    const preview = await this.deps.dispatcher.preview({ ...adapter.resourceRequest(task, this.probes.get(adapter.id)), holder: task.id, agentId: task.agentId,
643	      purpose: `${task.id} · отложенная ручная отправка`, origin: "owner", requiresExplicitRuntimeConfirmation: true }).catch(() => ({ granted: false, reason: "Ресурсный допуск не подтверждён." }));
644	    if (!preview.granted) {
645	      await this.queueWait(task, dispatch, ("reason" in preview ? preview.reason : undefined) ?? "Ресурсный допуск не подтверждён.", "handoff_wait_resources");
646	      return;
647	    }
648	    if (activeDispatch(task) !== dispatch || dispatch.state !== "scheduled" || task.pauseRequestedAt || task.cancelRequestedAt || !["paused","queued"].includes(task.state)) return;
649	    dispatch.state = "sending"; dispatch.waitingSince = undefined;
650	    await this.setState(task, "queued", `Безопасный момент найден: отправляется ${dispatch.executor} · ${dispatch.model}.`, "handoff_queue_release", { dispatchId: dispatch.id });
651	  }
652	
```

## Продуктовый код: повторный precheck — те же проверки, что делает старт

`apps/server/src/agent-ops/tasks.ts:484-503`

```ts
484	  dispatchPrecheck(task: AgentTask, executorId: string, workdir = task.workdir): string | undefined {
485	    const adapter = this.adapter(executorId);
486	    if (!adapter) return `Исполнителя ${executorId} нет в каталоге SnarkRoute.`;
487	    const probe = this.probes.get(adapter.id);
488	    if (!probe) return `${adapter.label}: подключение ещё не проверено; повторите через минуту.`;
489	    if (!probe.installed) return `${adapter.label} не подключён: ${probe.detail ?? "не обнаружен"}.`;
490	    if (probe.authenticated === false) return `${adapter.label}: требуется авторизация — ${probe.detail ?? "нет входа по подписке"}.`;
491	    const availability = this.deps.ledger.ownerAvailability(adapter.id);
492	    if (!availability.usable) return `${adapter.label}: ${availability.reason}`;
493	    if (workdir) {
494	      // Held keys are stored normalized; on Windows an unnormalized path differs only in case and matched nothing.
495	      const key = normalizeLockKey(workspaceLockKey(workdir));
496	      const held = this.deps.locks.list().find(lock => lock.ownerTaskId !== task.id && lockKeysOverlap(lock.key, key));
497	      if (held) return `Рабочая папка занята задачей ${held.ownerTaskId}: два исполнителя не меняют одни файлы одновременно.`;
498	    }
499	    return undefined;
500	  }
501	
502	  /**
503	   * D-28: the owner presses «Отправить исполнителю». Idempotent by requestKey; refuses at once with the exact reason;
```

## Продуктовый код: запрет повторной отправки при неоднозначном исходе

`apps/server/src/agent-ops/tasks.ts:423-443`

```ts
423	  /** Why a new dispatch of this task must not start now; undefined when it may. */
424	  dispatchBlocker(task: AgentTask): string | undefined {
425	    if (task.state === "cancelled" || task.cancelRequestedAt) return "Задача отменена; отменённую не возобновить — поставьте новую.";
426	    if (task.state === "verified") return "Задача уже выполнена и принята.";
427	    const closed = this.closedGoalReason(task);
428	    if (closed) return closed;
429	    if (task.callerExecution || isLegacyChatgptBrowserTask(task)) return "Поручение закреплено за исходным клиентом. Продолжить его можно только там с прежним ключом запроса.";
430	    if (this.running.has(task.id)) return "Задача сейчас выполняется; дождитесь окончания попытки или остановите её.";
431	    if (this.watching.has(task.id)) return "Процесс прошлой попытки ещё жив; повтор запрещён до его завершения.";
432	    if (this.verifying.has(task.id)) return "Приёмщик сейчас проверяет результат; дождитесь решения.";
433	    if (task.state === "unknown_outcome") return "Исход прошлой попытки неизвестен: сначала сверьте его («Продолжить с текущего состояния» или «Отметить ошибкой»).";
434	    if (activeDispatch(task)?.state === "scheduled") return "Уже в очереди. Для изменения выбора отзови отправку.";
435	    if (activeDispatch(task)) {
436	      if (task.state === "paused") return "Состояние задачи расходится с незавершённой передачей. Повтор запрещён до сверки исхода предыдущей попытки.";
437	      return "Задача уже отправлена исполнителю; дождитесь подтверждения или отзовите отправку.";
438	    }
439	
440	    return undefined;
441	  }
442	
443	  /** Saves a new prompt version (the owner's edit or a prepared continuation); identical text returns the latest version. */
```

## Продуктовый код: порядок и приоритет очереди во view владельца

`apps/server/src/agent-ops/tasks.ts:355-365`

```ts
355	    const prompt = currentHandoffPrompt(task, () => buildHandoffPrompt(task, { describeCheck }));
356	    const queued = activeDispatch(task)?.state === "scheduled" ? activeDispatch(task) : undefined;
357	    const queuedTasks = queued ? [...this.tasks.values()].filter(item => activeDispatch(item)?.state === "scheduled")
358	      .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt)) : [];
359	    const queueReason = queued ? (task.pauseRequestedAt ? "Поставлена на паузу владельцем." : this.dispatchPrecheck(task, queued.executor) ?? "Ждёт ресурсного допуска и безопасной границы запуска.") : undefined;
360	    return {
361	      view: taskView(task), integration: task.integration ?? null,
362	      status: handoffStatus(task), card: handoffCardView(task), manual: task.spec.dispatch === "manual",
363	      taskState: task.state, reason: task.reason, result: task.result ?? null,
364	      verification: task.reviews?.at(-1) ?? null,
365	      // The system plans the proof itself; its state is shown, and only a real decision is asked for.
```

## Продуктовый код: отзыв и остановка (владелец снимает сохранённую авторизацию)

`apps/server/src/agent-ops/tasks.ts:651-676`

```ts
651	  }
652	
653	  /** Withdraws a dispatch that has not started; a running attempt is stopped with stopDispatch. */
654	  async withdrawDispatch(id: string, identity: AgentIdentity): Promise<AgentTask> {
655	    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Отзывает отправку только владелец.", {}, 403);
656	    const task = this.require(id), dispatch = activeDispatch(task);
657	    if (!dispatch) throw new AgentOpsError("BAD_STATE", "Активной отправки нет.");
658	    if (this.running.has(id) || dispatch.attemptN !== undefined) throw new AgentOpsError("STILL_RUNNING", "Исполнитель уже запущен: используйте «Остановить попытку».");
659	    dispatch.state = "withdrawn"; dispatch.endedAt = this.iso(); dispatch.reason = "Отозвана владельцем до запуска.";
660	    await this.holdManual(task, "Отправка отозвана владельцем до запуска.");
661	    return task;
662	  }
663	
664	  /** Stops the running attempt of a manual dispatch; the task, its files and history stay for another dispatch. */
665	  async stopDispatch(id: string, identity: AgentIdentity): Promise<AgentTask> {
666	    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Останавливает попытку только владелец.", {}, 403);
667	    const task = this.require(id), running = this.running.get(id);
668	    if (!running || task.spec.dispatch !== "manual") throw new AgentOpsError("BAD_STATE", "Сейчас нет выполняющейся ручной попытки.");
669	    this.stopRequested.add(id);
670	    await this.event(task, "handoff_stop", "Владелец остановил попытку исполнителя.");
671	    running.controller.abort();
672	    return task;
673	  }
674	
675	  private async tryStartManual(task: AgentTask): Promise<void> {
676	    const dispatch = activeDispatch(task);
```

## Продуктовый код: статусы владельца целиком, «Выполняется» только при подтверждённом приёме

`apps/server/src/agent-ops/handoff.ts:183-222`

```ts
183	
184	export type HandoffStatusCode = "preparing" | "ready" | "scheduled" | "sending" | "accepted" | "running" | "awaiting_verification" | "done" | "error" | "paused" | "unknown" | "automatic" | "cancelled" | "blocked" | "rework";
185	
186	export const HANDOFF_STATUS_LABELS: Record<HandoffStatusCode, string> = {
187	  preparing: "Подготовка", ready: "Готова к передаче", scheduled: "В очереди", sending: "Отправляется", accepted: "Принята исполнителем", running: "Выполняется",
188	  awaiting_verification: "Ожидает проверки", done: "Выполнена", error: "Ошибка", paused: "Приостановлена", unknown: "Неизвестный результат",
189	  automatic: "В автоматической очереди", cancelled: "Отменена", blocked: "Нужно решение владельца", rework: "Требуется доработка"
190	};
191	
192	/** One status the owner reads, derived from the task state and its last dispatch; never claims more than they prove. */
193	export function handoffStatus(task: AgentTask): { code: HandoffStatusCode; label: string } {
194	  const code = ((): HandoffStatusCode => {
195	    const last = task.handoff?.dispatches.at(-1);
196	    if (task.state === "verified") return "done";
197	    if (task.state === "cancelled") return "cancelled";
198	    if (task.state === "unknown_outcome") return "unknown";
199	    if (task.state === "awaiting_verification") return "awaiting_verification";
200	    if (task.state === "blocked") return "blocked";
201	    if (last?.state === "scheduled") return task.pauseRequestedAt ? "paused" : "scheduled";
202	    if (last && ["sending", "accepted", "running"].includes(last.state)) {
203	      // Running without the executor's own session id is a started process, not yet a confirmed receipt.
204	      if (task.state === "running") return last.acceptedAt ? "running" : "sending";
205	      if (["queued", "waiting_window", "waiting_resources", "waiting_executor"].includes(task.state)) return "sending";
206	      // A paused task with an unfinished dispatch is contradictory, not evidence of a live executor.
207	      if (task.state === "paused") return "unknown";
208	      if (last.acceptedAt) return "accepted";
209	    }
210	    if (task.state === "failed") return "error";
211	    if (task.spec.dispatch === "manual") {
212	      if (last && (last.state === "failed" || last.state === "refused")) return "error";
213	      if (task.state === "paused" && task.pauseRequestedAt) return "paused";
214	      if (task.state === "paused" && task.ownerReviewHistory?.at(-1)?.decision === "rework"
215	        && task.ownerReviewHistory.at(-1)?.reviewId === task.reviews?.at(-1)?.id) return "rework";
216	      if (task.state === "paused" && last?.state === "finished" && task.reviews?.at(-1)?.decision !== "accept") return "rework";
217	      const card = handoffCardView(task);
218	      return !task.spec.handoff?.prompt && !task.handoff?.prompts.length && card.missing.length >= 4 ? "preparing" : "ready";
219	    }
220	    if (task.state === "paused") return "paused";
221	    return task.state === "running" ? "running" : "automatic";
222	  })();
```

## Продуктовый код: бесплатная детерминированная рекомендация

`apps/server/src/agent-ops/advanced-transports.ts:85-112`

```ts
85	    // Fresh login and quota before an irreversible start (at most once a minute).
86	    await this.executors.refresh();
87	    return this.deps.tasks.startDispatch(taskId, identity, request);
88	  }
89	
90	  /** Deterministic, no-model-call advice: router/ladder order first, then the live advanced model catalog. */
91	  async recommend(taskId: string, identity: AgentIdentity, refresh = false): Promise<AdvancedRecommendation> {
92	    const task = this.deps.tasks.requireReadable(taskId, identity);
93	    const views = await this.executors.views({ refresh });
94	    const byId = new Map(views.map(view => [view.id, view]));
95	    const candidates: AdvancedRecommendationCandidate[] = [];
96	    for (const route of this.deps.tasks.rank(task)) {
97	      const view = byId.get(route.executorId);
98	      if (!view || !view.enabled) continue;
99	      const model = view.models.find(item => item.available);
100	      const reason = route.suitable ? (view.blocker?.reason ?? route.reasons[0] ?? "подходит по маршруту") : (route.reasons[0] ?? "не подходит по маршруту");
101	      candidates.push({ executor: view.id, label: view.label, ...(model ? { model: model.id, ...(model.defaultEffort && model.efforts.includes(model.defaultEffort) ? { effort: model.defaultEffort } : {}) } : {}),
102	        available: Boolean(route.suitable && view.available && model), reason, quota: view.quota });
103	    }
104	    const available = candidates.filter(candidate => candidate.available);
105	    const recommended = available[0];
106	    const nextCandidate = candidates.find(candidate => candidate !== recommended);
107	    return { taskKind: task.spec.requirements?.kind ?? "text", reason: recommended
108	      ? `первый доступный по общему порядку исполнителей, ${recommended.reason}. Квота взята из общего журнала.`
109	      : "сейчас никого: ни один подходящий исполнитель не доступен. Причины и квоты показаны ниже.",
110	      ...(recommended ? { recommended } : {}), ...(nextCandidate ? { nextCandidate } : {}), candidates };
111	  }
112	}
```

## Продуктовый код: кнопка «Выбрать рекомендацию» только пишет выбор; доступность и две кнопки

`apps/launcher/src/AdvancedDispatch.tsx:156-162`

```ts
156	  const applyRecommendation = () => {
157	    const item = recommendation?.recommended;
158	    if (!item) return;
159	    const next = resolveChoice({ executor: item.executor, model: item.model, effort: item.effort }, executors);
160	    if (next) update(next);
161	  };
162	
```

## Продуктовый код: доступность одним словом и две кнопки

`apps/launcher/src/AdvancedDispatch.tsx:250-262`

```ts
250	      {executor?.blocker ? <p className="dispatchMissing" role="status">{executor.label}: {executor.blocker.reason}</p> : null}
251	      {executor?.automationNote ? <small className="secretaryContext">{executor.automationNote}</small> : null}
252	      <p className="dispatchMissing" role="status">Доступность: {availabilityLabel({ canSend, canQueue })}{ability.reason ? ` — ${ability.reason}` : canSend ? " — исполнитель свободен, можно запустить сейчас или сохранить в очередь." : ""}</p>
253	      <div className="opsActions">
254	        <button type="button" className="secretaryButton primary" disabled={!canSend} onClick={() => void send("now")}>{busy === "now" ? <LoaderCircle className="spin" /> : <Send />} Запустить сейчас</button>
255	        <button type="button" className="secretaryButton" disabled={!canQueue} onClick={() => void send("queue")}>{busy === "queue" ? <LoaderCircle className="spin" /> : <Send />} В очередь</button>
256	        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("refresh", () => load(true))}>Обновить квоты</button>
257	        {!view.pauseRequestedAt && view.status.code === "scheduled" ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("pause", () => request(`/tasks/${encodeURIComponent(taskId)}/pause`, { method: "POST", body: "{}" }), "Очередь поставлена на паузу.")}>Пауза</button> : null}
258	        {view.pauseRequestedAt ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("resume", () => request(`/tasks/${encodeURIComponent(taskId)}/resume`, { method: "POST", body: "{}" }), "Проверка очереди возобновлена.")}>Продолжить очередь</button> : null}
259	        {!['verified', 'cancelled'].includes(view.status.code) ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("cancel", () => request(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST", body: "{}" }), "Задача отменена.")}>Отменить</button> : null}
260	        {view.active && !view.active.acceptedAt ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("withdraw", () => request(`/tasks/${encodeURIComponent(taskId)}/dispatch/withdraw`, { method: "POST", body: "{}" }), "Отправка отозвана до приёма.")}><Undo2 /> Отозвать</button> : null}
261	        {view.active?.acceptedAt ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("stop", () => request(`/tasks/${encodeURIComponent(taskId)}/dispatch/stop`, { method: "POST", body: "{}" }), "Попытка остановлена; задача снова ждёт решения.")}><Square /> Остановить</button> : null}
262	      </div>
```

## Продуктовый код: разбор режима — неизвестное не становится очередью

`apps/server/src/routes/advanced-dispatch.ts:74-82`

```ts
74	  if (!executor || !model) throw new AgentOpsError("BAD_REQUEST", "Нужны исполнитель (executor) и модель (model). «По умолчанию» — тоже явный выбор модели.", {}, 400);
75	  if (!requestKey) throw new AgentOpsError("BAD_REQUEST", "Нужен requestKey: защита от повторной отправки.", {}, 400);
76	  const permissions = body.permissions && typeof body.permissions === "object" ? body.permissions as { shell?: unknown; network?: unknown } : undefined;
77	  const shell = ["none", "tests", "workspace"].includes(String(permissions?.shell)) ? permissions!.shell as "none" | "tests" | "workspace" : undefined;
78	  const mode = body.mode === "queue" ? "queue" : "now";
79	  return { executor, model, requestKey, mode, effort: text(body.effort, 40), prompt: typeof body.prompt === "string" && body.prompt.trim() ? body.prompt : undefined,
80	    workspace: text(body.workspace, 1000), isolation: body.isolation === "worktree" || body.isolation === "shared" ? body.isolation : undefined,
81	    permissions: permissions ? { ...(shell ? { shell } : {}), ...(typeof permissions.network === "boolean" ? { network: permissions.network } : {}) } : undefined,
82	    timeoutMinutes: typeof body.timeoutMinutes === "number" && Number.isFinite(body.timeoutMinutes) ? body.timeoutMinutes : undefined };
```

## Продуктовый код: доступность как её читает владелец

`apps/launcher/src/advancedDispatchModel.ts:91-125`

```ts
91	/**
92	 * D-28 clarification of 21.12.2026: what the two buttons may do right now. «Запустить сейчас» keeps its old
93	 * conditions, so a busy or unauthenticated executor still refuses it; «В очередь» saves one future authorization and
94	 * therefore tolerates a blocker the dispatcher can re-check later — but never a disabled executor, a missing transport
95	 * or a model the executor does not offer.
96	 */
97	export function dispatchAbility(input: {
98	  owner: boolean; blocked?: string | null; busy?: boolean; grantMissing?: boolean;
99	  executor?: Pick<AdvancedExecutorView, "enabled" | "blocker"> | undefined; model?: Pick<AdvancedModel, "available" | "reason"> | undefined;
100	}): { canSend: boolean; canQueue: boolean; reason?: string } {
101	  const { owner, blocked, busy, grantMissing, executor, model } = input;
102	  if (!owner) return { canSend: false, canQueue: false, reason: "Отправлять исполнителю может только владелец." };
103	  if (busy) return { canSend: false, canQueue: false, reason: "Предыдущее действие ещё выполняется." };
104	  if (blocked) return { canSend: false, canQueue: false, reason: blocked };
105	  if (!executor) return { canSend: false, canQueue: false, reason: "Исполнитель не выбран." };
106	  if (!executor.enabled) return { canSend: false, canQueue: false, reason: "Исполнитель отключён владельцем." };
107	  if (!model) return { canSend: false, canQueue: false, reason: "Модель не выбрана." };
108	  if (!model.available) return { canSend: false, canQueue: false, reason: `Модель недоступна: ${model.reason ?? "без причины от исполнителя"}.` };
109	  if (grantMissing) return { canSend: false, canQueue: false, reason: "Нужно явное разрешение на Bash и сеть для этой отправки." };
110	  const kind = executor.blocker?.kind;
111	  if (kind === "disabled" || kind === "no_transport") return { canSend: false, canQueue: false, reason: executor.blocker!.reason };
112	  if (kind) return { canSend: false, canQueue: true, reason: executor.blocker!.reason };
113	  return { canSend: true, canQueue: true };
114	}
115	
116	/** The one word the owner reads above the two buttons: what is possible with this executor right now, and why. */
117	export function availabilityLabel(ability: Pick<ReturnType<typeof dispatchAbility>, "canSend" | "canQueue">): "Можно запустить" | "Ожидает" | "Недоступно" {
118	  if (ability.canSend) return "Можно запустить";
119	  return ability.canQueue ? "Ожидает" : "Недоступно";
120	}
121	
122	export const DISPATCH_STATE_LABELS: Record<string, string> = {
123	  scheduled: "в очереди", sending: "отправляется", accepted: "принята исполнителем", running: "выполняется", finished: "попытка завершена", failed: "ошибка", refused: "отказ", withdrawn: "отозвана"
124	};
125	
```
