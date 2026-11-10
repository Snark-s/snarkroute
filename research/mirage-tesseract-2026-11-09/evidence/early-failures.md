# Ранние отказы: выписка из результатов инструментов

Первые проверки повторно использовали имена `*-filmstrip.*.log`, поэтому их текущие файлы содержат последний запуск. Ниже сохранены фактически полученные сообщения из протокола сессии; это выписка, а не неперезаписанный оригинальный stderr-файл.

## А, первая версия: 904 элемента сцены

Команда: `filmstrip`, 8 времён 0–5920 ms, tiles 480×270. Процесс завершился с кодом 1 через 56.4299 с. Максимальная общая память GPU в опросах: 2999 MiB; максимальная загрузка: 72%.

```text
[ERROR wgpu_hal::dx12::descriptor] Unable to allocate descriptors: RangeAllocationError { fragmented_free_length: 15 }
[WARN gpu_allocator::allocator::free_list_allocator] leak detected
Error: Render failed: GPU device lost (Unknown): Out of memory
```

Текущие исходные действия первой версии сохранены в `projects/A-metamorphosis/.tesseract-work/scene.json`. После общих материалов и объединения второстепенных объектов рендер 305 элементов прошёл.

## В, staging GLB в ограничивающей песочнице

Первая команда filmstrip завершилась с кодом 1 до рендера:

```text
Error: failed to access .../cache/0b9909076579419145798b84b757ced8f496088973b0d5508bb4132840c1cf1c/content/926c1b953f05acd0.glb
Access denied. (os error 5)
```

После переноса TEMP в папку исследования:

```text
Error: cannot stage packaged asset "robot"
Caused by: Access denied. (os error 5)
```

Штатное выполнение через механизм разрешений устранило блокировку. Оно не меняло ACL, SmartScreen, драйверы или конфигурацию Windows. Финальные логи успешного экспорта сохранены полностью.

## Ошибки авторинга, сохранённые отдельными файлами

- `B-cathedral-scene.stderr.log`: `baseColor` ошибочно передан как `vector3`.
- `B-cathedral-camera-dolly.stderr.log`: камера не имеет animatable property `scale`; исправлено на `orthographicScale`.
- `C-import-intentional-invalid-test.stderr.log`: намеренная проверка отказа для несуществующего свойства; хеш проекта до/после совпал.

## Численная стабильность

Первое строгое сравнение хеша при count-edit не прошло. Исследование расхождений: `stability/numeric-drift.json`. После проверки структуры и чисел с допуском 1e-9 доказательство сохранено в `stability-proof.json`; исходная сцена восстановлена. Ошибка первоначальной проверки не выдана за потерю ресурсов и не скрыта как успешный строгий хеш-тест.
