# Сервер Silent Payments: testnet и mainnet

Здесь всё, чтобы поднять на одном сервере два помощника кошелька Humid:

- **Tweak-сервер** — раздаёт открытые данные блоков, из которых кошелёк сам находит свои платежи. Ключей не видит.
- **Scan-нода** — сама ищет платежи за кошелёк. Для этого хранит его ключ сканирования (`b_scan`): видит все входящие Silent Payments и их суммы, но потратить не может.

Обоим нужна нода Liquid (`elementsd`), она входит в комплект. Для каждой сети поднимается своя тройка контейнеров.

| Контейнер               | Что делает                   | Порт на сервере (только `127.0.0.1`) |
| ----------------------- | ---------------------------- | ------------------------------------ |
| `elementsd-testnet`     | нода Liquid Testnet          | нет, доступна только внутри Docker   |
| `tweak-server-testnet`  | tweak-сервер testnet         | 13352                                |
| `scan-node-testnet`     | scan-нода testnet            | 13353                                |
| `elementsd-mainnet`     | нода Liquid                  | нет, доступна только внутри Docker   |
| `tweak-server-mainnet`  | tweak-сервер mainnet         | 23352                                |
| `scan-node-mainnet`     | scan-нода mainnet            | 23353                                |
| `caddy`                 | HTTPS для всех четырёх сразу | 80 и 443, открыты наружу             |

## Что нужно

- Linux-сервер (x86-64 или ARM64) с Docker и Compose v2.24 или новее.
- Память: 4 ГБ на одну сеть, 8 ГБ на обе.
- Диск: почти всё место занимает нода Liquid, она хранит всю цепь. Документация Liquid называет для mainnet около 50 ГБ и рост примерно на 10 ГБ в год, но сейчас цепь растёт быстрее: по блокам последних 4 месяцев (декабрь 2026) — около 30 ГБ в год. Индексы серверов за 4 месяца занимают сотни мегабайт. Берите SSD от 100 ГБ на обе сети и следите за свободным местом.
- Для доступа из интернета — домен, который указывает на сервер, и открытые порты 80 и 443. Scan-нода работает с кошельком только по HTTPS (кроме `localhost`).

## Запуск

```bash
git clone --branch sp/scan-modes https://github.com/foxic-1234/humid.git
cd humid/deploy/silent-payments
./init.sh        # создаёт .env со случайными паролями и ключами
nano .env        # выбрать сети, см. ниже
docker compose up -d --build
```

Сабмодули не нужны. Что именно запустится, решает одна строка в `.env`:

```bash
COMPOSE_PROFILES=testnet                 # только testnet
COMPOSE_PROFILES=mainnet                 # только mainnet
COMPOSE_PROFILES=testnet,mainnet         # обе сети
COMPOSE_PROFILES=testnet,mainnet,proxy   # обе сети и HTTPS наружу
```

Для HTTPS вместе с `proxy` задайте ещё две строки. Сертификат Caddy получит и продлит сам:

```bash
DOMAIN=sp.example.com
TRUSTED_PROXY_HOPS=1
```

`TRUSTED_PROXY_HOPS=1` ставьте только вместе с `proxy` (или своим обратным прокси): по нему серверы узнают настоящий адрес клиента и ограничивают частоту запросов каждому отдельно.

Если `proxy` не нужен, но на сервере уже есть nginx или другой прокси, направьте его на порты из таблицы, а `TRUSTED_PROXY_HOPS=1` оставьте.

## Первая синхронизация

Нода сначала скачивает всю сеть, и только дойдя до стартового блока (2 500 000 в testnet, 3 400 000 в mainnet), серверы начинают индексировать. Это занимает часы, для mainnet — возможно, больше суток. До этого в их логах раз в пять минут появляется `Waiting for elementsd: at block …`.

```bash
# на каком блоке нода
docker compose exec elementsd-testnet elements-cli -datadir=/data -conf=/data/rpc.conf getblockcount
# что готово на серверах
curl -s http://127.0.0.1:13352/v1/info   # tweak-сервер testnet
curl -s http://127.0.0.1:13353/v1/info   # scan-нода testnet
docker compose ps
docker compose logs -f --tail 50 tweak-server-testnet scan-node-testnet
```

Для mainnet замените `testnet` на `mainnet`, а порты на 23352 и 23353. Всё готово, когда высота в `/v1/info` совпала с высотой ноды. С этого момента tweak-сервер отдаёт и мемпул: `curl -s http://127.0.0.1:13352/v1/mempool` (до этого — 503).

При старте оба сервера пишут в лог строку `Curve arithmetic: …`. В образе там `libsecp256k1.so.2`: умножение точек идёт в библиотеке на C, примерно в 37 раз быстрее запасного варианта на JavaScript. Строка `javascript` значит, что библиотеку не нашли (например, при запуске без Docker); тогда установите `libsecp256k1` или укажите путь к ней в `SECP256K1_LIB`.

## Подключение кошелька

В кошельке: **Settings → Chains → нужная сеть → How payments are found**.

| Режим        | Адрес с доменом                                 | Адрес на этом же компьютере |
| ------------ | ----------------------------------------------- | --------------------------- |
| Tweak server | `https://sp.example.com/testnet/tweaks`         | `http://127.0.0.1:13352`    |
| Scan node    | `https://sp.example.com/testnet/scan`           | `http://127.0.0.1:13353`    |

Для mainnet — `/mainnet/tweaks` и `/mainnet/scan`, порты 23352 и 23353. Кнопка **Test** проверяет, что сервер отвечает, служит той же сети и какие блоки у него есть.

Чтобы сравнить скорость, в каждом режиме запустите **Rescan from block height** с одного и того же блока: таблица под выбором режима покажет число блоков, время и скорость.

## Обслуживание

**Обновление.** `git pull && docker compose up -d --build`. Данные лежат в томах Docker и сохраняются.

**Остановка.** `docker compose stop`. Не убивайте `elementsd` принудительно: он дописывает базу при выходе, и compose ждёт его до десяти минут.

**Выключить одну сеть.** Сначала `docker compose stop elementsd-testnet tweak-server-testnet scan-node-testnet`, затем уберите её из `COMPOSE_PROFILES`.

**Резервная копия.** Сохраните `.env` отдельно от сервера. Ключи `*_KMS_MASTER_KEY` шифруют ключи кошельков в базе scan-ноды: без них база бесполезна, а кошелькам придётся регистрироваться заново. Блоки и индексы копировать незачем, они восстанавливаются сами.

**Смена мастер-ключа scan-ноды** (например, если `.env` мог утечь). Инструмент перешифровывает ключи данных аккаунтов новым ключом одной транзакцией; ключи кошельков при этом не расшифровываются. Новый ключ сначала записывается в `.env` комментарием, чтобы не потерялся при обрыве сессии:

```bash
NEW_KEY=$(openssl rand -hex 32)
echo "#ROTATING_TESTNET_KMS_MASTER_KEY=$NEW_KEY" >> .env
docker compose stop scan-node-testnet
docker compose run --rm --no-deps -e NEW_KMS_LOCAL_MASTER_KEY="$NEW_KEY" scan-node-testnet \
  bun apps/scan-node/src/tools/rotateMasterKey.ts \
  && sed -i -e "s/^TESTNET_KMS_MASTER_KEY=.*/TESTNET_KMS_MASTER_KEY=$NEW_KEY/" \
            -e "/^#ROTATING_TESTNET_KMS_MASTER_KEY=/d" .env
docker compose up -d scan-node-testnet
```

Для mainnet — то же с `MAINNET_` и `scan-node-mainnet`. Если инструмент завершился ошибкой, в базе ничего не изменилось, а `.env` остаётся со старым ключом; повторный запуск с тем же `NEW_KEY` безопасен. Старые резервные копии базы по-прежнему открываются старым ключом: если он утёк, удалите и их.

**Начать с более раннего блока.** Индекс растёт только вверх, поэтому его надо построить заново:

```bash
docker compose rm -sf tweak-server-testnet scan-node-testnet
docker volume rm humid-sp_tweak-server-testnet humid-sp_scan-node-testnet
# изменить TESTNET_START_HEIGHT в .env
docker compose up -d
```

Вместе с томом scan-ноды удаляются зарегистрированные аккаунты. Кошельки зарегистрируются снова при следующем обновлении.

## Если что-то не так

| Признак                                                | Причина и что делать                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `run ./init.sh first`                                  | Нет файла `.env`: запустите `./init.sh`.                                                                                    |
| Кошелёк пишет `The server does not answer`             | Проверьте `curl` на сервере, затем домен, порты 80 и 443 и `docker compose logs caddy`.                                     |
| Caddy отвечает 502                                     | Нужная сеть не запущена: проверьте `COMPOSE_PROFILES` и `docker compose ps`.                                                |
| `elementsd runs chain …, refusing` или `not testnet`   | Сервер смотрит на ноду другой сети. Со штатным `docker-compose.yml` так не бывает: верните изменённый `ELEMENTSD_RPC_URL`.  |
| Кошелёк пишет, что на ноде нет блоков ниже некоторого  | История кошелька началась раньше стартового блока сервера. Постройте индекс заново с более раннего блока.                   |
| В логе `Curve arithmetic: javascript`                   | Сервер работает, но медленнее. Без Docker установите `libsecp256k1` (в Debian и Ubuntu — `libsecp256k1-1` или `libsecp256k1-2`) или задайте `SECP256K1_LIB`. |
| Нода не растёт                                         | `docker compose logs --tail 50 elementsd-testnet`; чаще всего кончилось место на диске.                                     |
| Нода стоит, в логах подряд `is stalling block download` | Несколько блоков подряд заполнены целиком, и нода отключает всех, кто не отдал блок за 2 секунды (в testnet — около блоков 548 800 и 551 770). См. «Нода застряла» ниже. |

### Нода застряла

Пусть нода качает с одного узла: единственный узел она за медлительность не отключает. Выберите узел с самым маленьким `pingtime` и свежим `synced_headers`:

```bash
docker compose exec elementsd-testnet elements-cli -datadir=/data -conf=/data/rpc.conf getpeerinfo
```

Впишите его `addr` в `.env`, например `TESTNET_CONNECT=132.226.223.49:8080`, и выполните `docker compose up -d`. Когда нода пройдёт этот участок, очистите строку и повторите `docker compose up -d`: с несколькими узлами быстрее.

Подробности протокола scan-ноды — в `docs/scan-node-protocol.md`, эксплуатации — в `docs/scan-node-operations.md`, о том, чему кошелёк доверяет, — в `docs/wallet-scanner-security.md`.
