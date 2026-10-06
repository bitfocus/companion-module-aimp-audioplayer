# Companion AIMP Module

[English](#english) | [Русский](#русский)

---

## English

A Bitfocus Companion module for remote control of the AIMP music player over **WebSocket**. The module requires the **AIMP HTTP Remote Control** plugin to be installed in the player — available from the AIMP add-ons catalog on the player's website or from the [repository](https://github.com/slv-tech/AIMP-HTTP-Remote-Control).

The plugin must be running in **WebSocket** mode: in AIMP open **Settings → Plugins → AIMP HTTP Remote Control** and set **Server mode** to `WebSocket`. HTTP mode is not supported by this module.

### Build

```
yarn install
yarn build
```

### Setup

Install the module in Companion via the modules menu. Enter the host and the WebSocket port (default: `19122`). The port and network interface can also be changed in the plugin settings within the player itself.

Player state arrives as push events from AIMP, so there is no polling interval to configure.

### Tests

```
yarn test
```

---

## Русский

Модуль Bitfocus Companion для удалённого управления плеером AIMP по **WebSocket**. Для работы модуля необходимо установить плагин **AIMP HTTP Remote Control** в сам плеер — доступен из каталога дополнений на сайте плеера или из [репозитория](https://github.com/slv-tech/AIMP-HTTP-Remote-Control).

Плагин должен работать в режиме **WebSocket**: в AIMP откройте **Настройки → Плагины → AIMP HTTP Remote Control** и переключите **Server mode** на `WebSocket`. Режим HTTP этим модулем не поддерживается.

### Сборка

```
yarn install
yarn build
```

### Запуск

Установите модуль в Companion через меню modules. Укажите хост и WebSocket-порт (по умолчанию `19122`). Порт и сетевой интерфейс также можно изменить в настройках плагина в самом плеере.

Состояние плеера приходит push-событиями от AIMP, поэтому настраивать интервал опроса не нужно.

### Тесты

```
yarn test
```
