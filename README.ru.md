# Tunnel Publish

[English README](README.md)

Tunnel Publish 0.1.0 публикует HTTP-приложения из Docker Compose через исходящий TLS-мост OpenTunnel. Контейнер получает публичный HTTPS-адрес, сохраняет identity в томе и передаёт трафик HTTP-сервису напрямую или через reverse proxy. Для приложения не требуется SDK.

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

## Быстрый запуск без reverse proxy

Из корня репозитория запустите минимальное HTTP-приложение с опубликованным образом:

~~~powershell
docker compose -f examples/direct/compose.yaml up -d
docker compose -f examples/direct/compose.yaml exec tunnel-publish tunnel-publish status
~~~

Откройте адрес из вывода после перехода в `connected`. Для Traefik также подготовлен [готовый пример](examples/traefik/); после получения имени укажите его в публикационных правилах в файле `traefik-publication.yaml` и перезапустите Traefik.

## Запуск примера Nginx

Из корня репозитория в PowerShell или терминале с Docker Compose v2:

```powershell
docker pull ghcr.io/lotargo/tunnel-publish:0.1.0
docker compose -p tunnel-publish-demo -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml up -d --build
docker compose -p tunnel-publish-demo -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml exec tunnel-publish tunnel-publish status
```

Запуск регистрирует публичный поддомен OpenTunnel. Дождитесь состояния `connected` и откройте URL из вывода `status`. Выпуск первого сертификата может занять несколько минут. На странице доступны обычный HTTP-запрос, WebSocket и SSE.

Для теста закрытого API можно создать свой случайный тестовый токен, сохранить его в файле вне Git и передать Compose переменную `TUNNEL_PUBLISH_DEMO_TOKEN_FILE` с абсолютным путём к этому файлу. Сервис принимает его как `Authorization: Bearer <token>`. Без заданного токена защищённый endpoint возвращает 401.

## Подключение к своему проекту

Tunnel Publish является обычным сервисом Docker Compose. Его можно включить в основной `compose.yaml` вместе с frontend, backend, базой данных, Redis и reverse proxy. В Docker Desktop все контейнеры будут отображаться в одной группе проекта. Отдельный Compose-проект для туннеля не нужен.

### Выберите способ публикации

| Схема | Когда подходит |
|---|---|
| Tunnel Publish → HTTP-сервис | Один сайт, одно приложение или отдельный публичный API со своими правилами доступа |
| Tunnel Publish → Nginx → сервисы | SPA и API на одном адресе, маршрутизация по путям, WebSocket, SSE, управление доступом |
| Tunnel Publish → Traefik → сервисы | Проект уже использует Traefik или его роутеры и middleware |

В каждом случае OpenTunnel выдаёт публичный HTTPS-адрес. Tunnel Publish направляет соединение к указанному Docker-сервису. Reverse proxy, если он предусмотрен проектом, распределяет HTTP-запросы и применяет политику доступа.

### 1. Получите образ Tunnel Publish

Один раз на Docker host:

```powershell
docker pull ghcr.io/lotargo/tunnel-publish:0.1.0
```

Публичный образ доступен в GitHub Container Registry без авторизации. Один образ используется во всех проектах на компьютере. Каждый проект запускает собственный контейнер с собственным `publish.yaml` и именованным томом identity. При переносе на другой Docker host Compose сам загрузит образ. Для локальной разработки из исходников выполните `docker build -t tunnel-publish:local .` и укажите `image: tunnel-publish:local` или переменную `TUNNEL_PUBLISH_IMAGE=tunnel-publish:local` в готовом примере.

### 2. Проект с Nginx

Допустим, приложение состоит из frontend (порт 3000), backend (порт 8080) и Redis. Frontend и backend должны слушать `0.0.0.0` внутри своих контейнеров. Проект имеет свою структуру:

```text
my-app/
  compose.yaml
  publish.yaml
  nginx.conf
  publication.conf
  frontend/
    Dockerfile
  backend/
    Dockerfile
```

Скопируйте готовые [nginx.conf](examples/nginx/demo/nginx.conf) и [publication.conf](examples/nginx/publication.conf) из демонстрационного проекта в корень своего проекта. В `publication.conf` поменяйте `web:3000` на `frontend:3000`, `api:8080` на `backend:8080`, `172.16.244.2` на `172.16.246.2` и `172.16.244.3` на `172.16.246.3`. Так основному демо и своему проекту можно назначить разные сети.

Пример полного `compose.yaml` с Tunnel Publish внутри группы `my-app`.

```yaml
name: my-app
services:
  frontend:
    build: ./frontend
    networks: [app]

  backend:
    build: ./backend
    networks: [app, data]
    environment:
      REDIS_URL: redis://redis:6379
    depends_on: [redis]

  redis:
    image: redis:7-alpine
    networks: [data]
    volumes:
      - redis-data:/data

  nginx:
    image: nginx:stable-alpine
    entrypoint: ["nginx", "-g", "daemon off;"]
    user: "101:101"
    init: true
    read_only: true
    tmpfs: ["/tmp:size=32m,mode=1777"]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    networks:
      app: {}
      publish-edge:
        ipv4_address: 172.16.246.3
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
      - ./publication.conf:/etc/nginx/conf.d/publication.conf:ro
    depends_on: [frontend, backend]

  tunnel-publish:
    image: ghcr.io/lotargo/tunnel-publish:0.1.0
    command: ["run", "--config", "/config/publish.yaml"]
    user: "1000:1000"
    init: true
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp:size=32m,mode=1777
      - /run/tunnel-publish:uid=1000,gid=1000,mode=0700
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    volumes:
      - ./publish.yaml:/config/publish.yaml:ro
      - tunnel-publish-state:/state
    networks:
      publish-edge:
        ipv4_address: 172.16.246.2
    depends_on: [nginx]
    healthcheck:
      test: ["CMD", "tunnel-publish", "health", "--ready"]
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 60s

networks:
  app:
    internal: true
  data:
    internal: true
  publish-edge:
    ipam:
      config:
        - subnet: 172.16.246.0/28

volumes:
  redis-data:
  tunnel-publish-state:
```

Файл `publish.yaml` рядом с Compose.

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

В `target` указывается имя Docker-сервиса и его внутренний порт. Compose разрешает `nginx` через Docker DNS, поэтому пробрасывать порт через `ports` или настраивать входящие подключения к ПК не требуется. Порт 8080 в данном примере слушает Nginx, а proxyProtocol передаёт исходный адрес клиента и имя публичного хоста.

```mermaid
flowchart LR
    Relay[OpenTunnel] --> Publish
    subgraph Project[Compose-проект my-app]
        subgraph Edge[Сеть publish-edge]
            Publish[Tunnel Publish] --> Nginx
        end
        subgraph App[Сеть app]
            Nginx --> Frontend
            Nginx --> Backend
        end
        subgraph Data[Сеть data]
            Backend --> Redis
        end
    end
```

У готового Nginx-шаблона следующие правила:

- `/` направляется во frontend.
- `/api/public/` направляется в backend. Остальные `/api/` и `/admin/` закрыты.
- `/ws` и `/events` направляются в backend с настройками WebSocket и SSE.

Для своего приложения адаптируйте разрешённые пути и авторизацию в `publication.conf`. Шаблон использует Nginx 1.27.3 или новее с модулем realip и динамическим Docker DNS. Если Nginx уже присутствует в проекте, сохраните его существующие сети, порты и правила, добавьте только выделенную сеть и публикационный listener.

Сеть `publish-edge` должна иметь обычный исходящий доступ в интернет. Сети `app` и `data` изолированы. Если backend должен обращаться к внешним API, подключите его к подходящей сети с исходящим доступом. Для каждого Compose-проекта на одном Docker host выберите свободную edge-подсеть. IP туннеля и прокси в Compose должны совпасть с адресами в конфигурации Nginx.

### 3. Запуск проекта и получение адреса

В каталоге `my-app`:

```powershell
docker compose config --quiet
docker compose run --rm --no-deps tunnel-publish validate --config /config/publish.yaml
docker compose up -d --build
docker compose exec tunnel-publish tunnel-publish status
```

После получения состояния `connected` появится адрес вида `https://demo.<id>.opentunnel.xyz`. HTTPS завершается в Tunnel Publish. Локальные сервисы продолжают принимать обычный HTTP на своих внутренних портах.

Для SPA и API на одном адресе frontend может обращаться к `/api/public/` относительным URL. Проверьте allowed hosts, публичный base URL, Cookie, CORS и CSRF в штатной конфигурации вашего фреймворка.

### 4. Вариант напрямую, без Nginx или Traefik

Для простого HTTP-приложения Tunnel Publish может подключаться к самому сервису. Возьмите Compose из предыдущего раздела и внесите изменения:

- Удалите блок `nginx` и зависимость `depends_on: [nginx]` у `tunnel-publish`. В `tunnel-publish` можно указать `depends_on: [frontend, backend]`.
- Подключите публикуемые сервисы к `publish-edge`, оставив их существующие сети. У frontend получится `networks: [app, publish-edge]`, у backend `networks: [app, data, publish-edge]`. Redis остаётся только в `data`.
- В прямом режиме фиксированные IP не нужны. Замените блок сетей `tunnel-publish` на `networks: [publish-edge]`, а определение `publish-edge` внизу Compose на `publish-edge: {}`. Docker назначит адреса автоматически, исключая конфликт статического IP с динамическими адресами приложений. Если меняете уже работающую сеть и имена сервисов перестали разрешаться, обновите подключение контейнеров командой `docker compose up -d --force-recreate frontend backend tunnel-publish`.
- Сохраните именованный том, настройки безопасности и healthcheck издателя.

```yaml
version: 1
profile: my-app
provider:
  type: opentunnel
  api: https://opentunnel.xyz
routes:
  web:
    target: frontend:3000
    proxyProtocol: none
  api:
    target: backend:8080
    proxyProtocol: none
```

Каждый маршрут получит отдельный публичный адрес (`web.<id>.opentunnel.xyz` и `api.<id>.opentunnel.xyz`). Если приложение монолитное, достаточно одного маршрута к нему. Для разных адресов настройте API base URL и CORS в frontend и backend.

В прямом режиме HTTP-сервис получает все пути, доступные на выбранном порту. Приложение самостоятельно проверяет пользовательский доступ и входные заголовки. При `proxyProtocol: none` исходный IP посетителя через доверенный PROXY v2 не передаётся, а клиентские forwarding-заголовки следует считать недоверенными. Маршрутизация по HTTP-путям внутри одного поддомена в прямом режиме выполняется целевым приложением. Два поддомена, обычный HTTP, авторизация, WebSocket, SSE и восстановление после перезапуска проверены через Cloud Shell.

### 5. Вариант с Traefik

В том же Compose вместо сервиса `nginx` используйте Traefik 3 с file provider. Docker socket для такого подключения не нужен. Сохраните три сети и блок `tunnel-publish`, изменив его `depends_on` на `[traefik]`.

```yaml
  traefik:
    image: traefik:v3
    user: "1000:1000"
    init: true
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    command:
      - "--entrypoints.publish.address=172.16.246.3:8080"
      - "--entrypoints.publish.proxyprotocol.trustedips=172.16.246.2/32"
      - "--providers.file.filename=/etc/traefik/publication.yaml"
    volumes:
      - ./traefik-publication.yaml:/etc/traefik/publication.yaml:ro
    networks:
      app: {}
      publish-edge:
        ipv4_address: 172.16.246.3
    depends_on: [frontend, backend]
```

В `publish.yaml` направьте маршрут `demo` на `traefik:8080` с `proxyProtocol: v2`.

В `traefik-publication.yaml` задайте разрешённые HTTP-маршруты. Замените `demo.replace-me.opentunnel.xyz` в обоих правилах на hostname из `tunnel-publish status` после получения адреса.

```yaml
http:
  routers:
    frontend:
      entryPoints: [publish]
      rule: >-
        Host(`demo.replace-me.opentunnel.xyz`) && PathPrefix(`/`) &&
        !Path(`/api`) && !PathPrefix(`/api/`) &&
        !Path(`/admin`) && !PathPrefix(`/admin/`)
      priority: 1
      middlewares: [publication-headers]
      service: frontend

    backend:
      entryPoints: [publish]
      rule: >-
        Host(`demo.replace-me.opentunnel.xyz`) &&
        (PathPrefix(`/api/public/`) || Path(`/ws`) || Path(`/events`))
      priority: 100
      middlewares: [publication-headers]
      service: backend

  middlewares:
    publication-headers:
      headers:
        customRequestHeaders:
          X-Forwarded-Proto: https
          X-Forwarded-Port: "443"
          Forwarded: ""
          CF-Connecting-IP: ""
          True-Client-IP: ""
          X-Authenticated-User: ""
          X-Original-URL: ""
          X-Rewrite-URL: ""
        contentTypeNosniff: true

  services:
    frontend:
      loadBalancer:
        servers:
          - url: http://frontend:3000

    backend:
      loadBalancer:
        servers:
          - url: http://backend:8080
```

После изменения hostname выполните `docker compose restart traefik`. В дальнейшем добавляйте middleware для нужной авторизации, rate limiting и других правил доступа.

Traefik принимает на PROXY-listener также обычные соединения, поэтому выделенная edge-сеть без host ports и ограничение `trustedIPs` важны. В этом шаблоне допустимый HTTP Host задан явно. Проверка соответствия Host служебному authority из PROXY v2 реализована в Nginx-примере. Конфигурация Traefik приведена по [документации entryPoints](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/), [file provider](https://doc.traefik.io/traefik/reference/dynamic-configuration/file/) и [Headers](https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/headers/); схема проверена через публичный OpenTunnel и независимый клиент Google Cloud Shell с Traefik 3.8.3.

### Основной Compose и overlay

Если удобнее хранить настройки публикации в отдельном файле, используйте [compose.publish.yaml](examples/nginx/compose.publish.yaml). Он является дополнением основного Compose и создаёт контейнеры в той же группе. Запускайте оба файла вместе из каталога своего проекта:

```powershell
docker compose -f compose.yaml -f compose.publish.yaml up -d
docker compose -f compose.yaml -f compose.publish.yaml exec tunnel-publish tunnel-publish status
```

При неявной сети `default` у существующего Nginx явно сохраните её при добавлении `publish-edge`. У каждого отдельно запущенного Compose-проекта должно быть своё имя, профиль и том identity, чтобы адреса не конфликтовали.

## Управление

| Команда | Действие |
|---|---|
| `tunnel-publish validate --config FILE` | Проверка YAML до внешнего соединения |
| `tunnel-publish run --config FILE` | Запуск публикации в foreground |
| `tunnel-publish status [--json]` | Адреса, готовность транспорта, соединения и срок сертификата |
| `tunnel-publish health --ready` | Код 0 при готовом bridge |
| `tunnel-publish revoke --config FILE` | Подтверждённое удаление регистрации на шлюзе |

При остановке или пересоздании контейнера с тем же томом публичное имя сохраняется. Чтобы прекратить публикацию временно, выполните `docker compose stop tunnel-publish`. Другие сервисы проекта продолжат работать. Для отзыва имени выполните в каталоге нужного Compose-проекта:

```powershell
docker compose stop tunnel-publish
docker compose rm -f tunnel-publish
docker compose run --rm --no-deps tunnel-publish revoke --config /config/publish.yaml
```

Если используете overlay, добавляйте `-f compose.yaml -f compose.publish.yaml` к каждой команде. Для демонстрационного проекта используйте также `-p tunnel-publish-demo` и пути к его Compose-файлам. Отзыв изменяет регистрацию на OpenTunnel. Следующий запуск создаст новый адрес. Храните том identity, пока нужен исходный адрес.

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
