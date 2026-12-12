# SnarkBridge: результаты поручений Мастерской (D-28)

Причина: `agent_status(t-...)` отправляет все remote ID в API Бужи; `_workshop_view` отбрасывает результат и решение Приёмщика. Корень `I:\SnarkBridge` доступен текущему клиенту только для чтения, поэтому это подготовленный патч для владельца, а не внесённое изменение. Не менять правила авторизации и не выдавать чужие задачи.

## Изменения в bridge_orchestration.py

1. В `_workshop_view` после поля `"blocked"` добавить поля из авторизованного ответа handoff API:

```python
"remote_state": view.get("taskState"),
"reason": view.get("reason"),
"verified": view.get("taskState") == "verified",
"execution_result": redact(view.get("result")),
"verification": redact(view.get("verification")),
"workspace": view.get("workspace"),
"worktree": view.get("worktree"),
```

В список полей last_dispatch добавить changedFiles, actualModel, sessionId. Не подменять результат решением Приёмщика.

2. Перед `agent_status` добавить:

```python
def _owned_workshop_receipt(remote_id: str, owner: str):
    """Resolve only a receipt of this authenticated client."""
    with _LOCK:
        for path in _store().glob("agent_*.json"):
            value = json.loads(path.read_text(encoding="utf-8"))
            if (value.get("owner") == owner
                    and value.get("executor") == "snarkroute-workshop"
                    and value.get("snarkroute_task_id") == remote_id):
                return value["id"]
    return None
```

В начале существующей ветки `if re.fullmatch(r't-\\d{8}-[a-f0-9]{8}',identifier):` внутри agent_status, до вызова API Бужи:

```python
        receipt = _owned_workshop_receipt(identifier, owner)
        if receipt is not None:
            with _LOCK:
                path, value = _read_owned(receipt, "agent_", owner)
                return _public(_workshop_refresh(path, value))
```

Для остальных remote ID сохранить прежнюю проверку Бужи. Не добавлять поиск по чужим задачам и не менять owner. 

3. Заменить agent_result:

```python
def agent_result(identifier: str) -> dict:
    """Read the persisted result and bounded log of an owned Workshop task."""
    owner = authorize("agent:execute")
    observed = agent_status(identifier)
    if observed.get("executor") != "snarkroute-workshop":
        return observed
    receipt = (_owned_workshop_receipt(identifier, owner)
               if re.fullmatch(r't-\\d{8}-[a-f0-9]{8}', identifier)
               else identifier)
    if not receipt:
        return observed
    with _LOCK:
        _, saved = _read_owned(receipt, "agent_", owner)
        if saved.get("executor") != "snarkroute-workshop":
            return observed
        remote_id = saved["snarkroute_task_id"]
    try:
        log = _buzha_http("GET", "/api/agent-ops/tasks/" + remote_id + "/log", owner).get("log", "")
        safe_log = redact(log)
        observed["result"]["execution_log"] = safe_log[-20000:] if isinstance(safe_log, str) else safe_log
        observed["result"]["execution_log_truncated"] = isinstance(safe_log, str) and len(safe_log) > 20000
    except Exception as error:
        observed["result"]["log_error"] = redact({
            "code": getattr(error, "code", "UPSTREAM_UNAVAILABLE"),
            "message": str(error)
        })
    return observed
```

Перед применением проверить точные названия полей handoff API в текущем SnarkRoute; SnarkRoute уже возвращает taskState, reason, result, verification, workspace, worktree. Если поля отсутствуют в старой версии, они остаются None. Не изменять историю и не запускать новые поручения.

## Приёмка

- Собственная задача, запрошенная по agent_ ID и t-ID: один и тот же результат, отчёт, рабочая ветка и решение Приёмщика.
- Отказ Приёмщика не отображается как verified/succeeded.
- Чужой receipt и чужой remote ID недоступны; не использовать credentials владельца.
- Ошибка чтения журнала не уничтожает доступный результат.
- Журнал ограничен по длине, существующий redact применяется до передачи; проверить отсутствие секретов в ответах.
- Существующий маршрут Бужи и обработка agent_list остаются работоспособными.
- Проверить DK NEURO t-20261210-f989c4bc без повторного запуска.

Патч подготовлен по фактически прочитанному коду. Применение и тестирование в SnarkBridge требуют разрешённого владельцем доступа на запись. 
