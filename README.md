# Tunnel Publish

Tunnel Publish 0.1.0 публикует HTTP-приложения из Docker Compose через исходящий TLS-мост OpenTunnel. Контейнер получает публичный HTTPS-адрес, сохраняет identity в томе и передаёт трафик существующему reverse proxy. Для приложения не требуется SDK.

Первый выпуск использует OpenTunnel SDK 0.7.0 и Node.js 24. Пример включает Nginx, веб-интерфейс, API с WebSocket и SSE, а также изолированный сервис данных.

```mermaid
flowchart LR
    Client[HTTPS / WSS / SSE] --> Relay[OpenTunnel]
    Relay -->|TLS| Publisher[Tunnel Publish]
    Publisher -->|HTTP + PROXY v2| Nginx[Nginx]
    Nginx --> Web[Frontend]
    Nginx --> API[API]
    API --> Private[(Private data)]
```

## Запуск примера

Из корня репозитория в PowerShell или терминале с Docker Compose v2:

```powershell
docker build -t tunnel-publish:local .
docker compose -p tunnel-publish-demo -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml up -d --build
docker compose -p tunnel-publish-demo -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml exec tunnel-publish tunnel-publish status
```

Запуск регистрирует публичный поддомен OpenTunnel. Дождитесь состояния `connected` и откройте URL из вывода `status`. Выпуск первого сертификата может занять несколько минут. На странице доступны обычный HTTP-запрос, WebSocket и SSE.

Для теста закрытого API можно создать свой случайный тестовый токен, сохранить его в файле вне Git и передать Compose переменную `TUNNEL_PUBLISH_DEMO_TOKEN_FILE` с абсолютным путём к этому файлу. Сервис принимает его как `Authorization: Bearer <token>`. Без заданного токена защищённый endpoint возвращает 401.

## Интеграция в проект

1. Скопируйте файлы overlay, YAML и Nginx-конфигурации из примера в каталог с основным Compose. Добавьте к существующему Compose сервис `tunnel-publish` и выделенную сеть по образцу [compose.publish.yaml](examples/nginx/compose.publish.yaml). Сервис Nginx должен сохранить свои текущие сети и получить интерфейс в новой сети.
2. Создайте `publish.yaml` рядом с основным Compose-файлом. Выберите уникальный профиль и отдельный том identity для проекта.

   ```yaml
   version: 1
   profile: my-app
   provider:
     type: opentunnel
     api: https://opentunnel.xyz
   routes:
     demo:
       target: nginx:8080
       proxyProtocol: v2
   ```

3. Добавьте в HTTP-контекст Nginx [publication.conf](examples/nginx/publication.conf), адаптировав upstream, разрешённые пути и настройки авторизации под приложение. Требуется Nginx 1.27.3 или новее с модулем realip для динамического разрешения Docker DNS и доверенного PROXY v2. Для нескольких Compose-проектов на одном Docker host задайте каждому свою свободную edge-подсеть и соответствующие IP в Nginx и Compose.
4. Запустите основной Compose с overlay и проверьте состояние.

   ```powershell
   docker compose -f compose.yaml -f compose.publish.yaml up -d
   docker compose -f compose.yaml -f compose.publish.yaml exec tunnel-publish tunnel-publish status --json
   ```

Каждая запись в `routes` соответствует отдельному публичному имени. Можно направить несколько имён на один Nginx, а маршрутизацию по доменам и путям выполнять в его конфигурации. Режим `proxyProtocol: none` доступен для HTTP-сервиса без поддержки PROXY protocol. Политика доступа и доверие к заголовкам в этом режиме определяются целевым сервисом.

## Управление

| Команда | Действие |
|---|---|
| `tunnel-publish validate --config FILE` | Проверка YAML до внешнего соединения |
| `tunnel-publish run --config FILE` | Запуск публикации в foreground |
| `tunnel-publish status [--json]` | Адреса, готовность транспорта, соединения и срок сертификата |
| `tunnel-publish health --ready` | Код 0 при готовом bridge |
| `tunnel-publish revoke --config FILE` | Подтверждённое удаление регистрации на шлюзе |

При остановке или пересоздании контейнера с тем же томом публичное имя сохраняется. Чтобы прекратить публикацию временно, выполните `docker compose stop tunnel-publish`. Для отзыва имени выполните в нужном Compose-проекте:

```powershell
docker compose -f compose.yaml -f compose.publish.yaml stop tunnel-publish
docker compose -f compose.yaml -f compose.publish.yaml rm -f tunnel-publish
docker compose -f compose.yaml -f compose.publish.yaml run --rm --no-deps tunnel-publish revoke --config /config/publish.yaml
```

Для примера добавьте `-p tunnel-publish-demo` и пути к его Compose-файлам. Отзыв изменяет регистрацию на OpenTunnel. Следующий запуск создаст новый адрес. Храните том identity, пока нужен исходный адрес.

## Безопасность

- Публикуются только явно заданные targets. В примере наружу выходят frontend, выбранные API, WebSocket и SSE. Приватный сервис данных доступен через внутреннюю сеть API.
- Nginx проверяет TCP-источник PROXY v2 и совпадение Host с authority, перезаписывает доверенные заголовки адреса клиента, применяет правила доступа и ограничения частоты.
- Издатель работает под UID 1000, с read-only rootfs, без дополнительных capabilities, Docker socket и host ports. Identity хранится в именованном томе с ограниченными правами, эксклюзивный flock предотвращает параллельное владение томом.
- Состояние доступно через локальный Unix-сокет. Healthcheck проверяет готовность транспорта. HTTP-сервисы могут иметь собственные проверки готовности.
- При сетевом сбое SDK восстанавливает bridge. Клиентские HTTP/WS/SSE-соединения создаются заново, восстановление прикладной сессии зависит от приложения.

Публичный адрес доступен любому посетителю, которому известен URL, в пределах правил Nginx и приложения. OpenTunnel является внешним шлюзом, поэтому доступность и пропускная способность зависят от него, локальной машины и сетевого маршрута.

## Проверки

```powershell
npm ci
npm test
npm run validate:example
docker compose -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml config --quiet
```

Внешние проверки запускаются на независимом клиенте с Python:

```powershell
python -m pip install -r test/e2e/requirements.txt
python test/e2e/security.py https://HOSTNAME /path/to/demo-token.txt
python test/e2e/stream-client.py mixed https://HOSTNAME --source external --ws 6 --sse 6 --http 8
python test/e2e/stream-client.py recovery https://HOSTNAME --source external
```

Для recovery после сообщения `RECOVERY_READY` нужен контролируемый обрыв сети или остановка издателя и его последующее восстановление. Источник запроса должен находиться вне Docker host. Сценарий `--resolve-once` позволяет отдельно от взаимодействия с DNS измерить транспорт с сохранённой проверкой TLS.

[Архитектура](ARCHITECTURE.md) · [Результаты испытаний](docs/verification.md) · [Лицензия](LICENSE)
