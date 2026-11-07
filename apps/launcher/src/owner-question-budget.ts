export type OwnerQuestionBudget = {
  budget: boolean;
  reason: string;
  usage?: { subscriptionRunsUsed: number; limits: { subscriptionRuns: number } };
  taskUsage?: { activeMinutesUsed: number; activeMinutesLimit: number; subscriptionRunsUsed: number; subscriptionRunsLimit: number };
};

/** Show the actual blocker; active time and allocated runs are not provider quota. */
export function ownerQuestionBudgetText(question: OwnerQuestionBudget): string {
  if (!question.budget) return question.reason;
  const used = question.taskUsage?.subscriptionRunsUsed ?? question.usage?.subscriptionRunsUsed ?? "?";
  const limit = question.taskUsage?.subscriptionRunsLimit ?? question.usage?.limits.subscriptionRuns ?? "?";
  const time = question.taskUsage ? ` Активное время: ${Math.round(question.taskUsage.activeMinutesUsed * 10) / 10} из ${Math.round(question.taskUsage.activeMinutesLimit * 10) / 10} мин.` : "";
  return `${question.reason} Подписочных запусков использовано: ${used} из ${limit}.${time} «Продлить» добавит 12 запусков и выделит не менее часа дальнейшей активной работы. Это выделенный запас задачи, а не остаток подписки у провайдера.`;
}
