# Gleipnir — что установить

Выберите роль машины. AMD64, x64 и x86_64 обозначают одну архитектуру для процессоров Intel и AMD. ARM64 также называется AArch64. Здесь RISC-V означает riscv64. Проверить систему можно через `uname -m` в Linux или `[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture` в PowerShell.

| Роль | Обязательные компоненты |
| --- | --- |
| Настольное приложение Windows | [WebView2 Evergreen Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) и Microsoft Visual C++ Runtime для [x64](https://aka.ms/vs/17/release/vc_redist.x64.exe) или [ARM64](https://aka.ms/vs/17/release/vc_redist.arm64.exe). Для Cluster и TypeScript LSP нужен [Node.js LTS](https://nodejs.org/en/download) в PATH |
| Настольное приложение Linux | Графический сеанс. Системные зависимости устанавливаются через `sudo apt install ./имя.deb` или `sudo pacman -U ./имя.pkg.tar.zst` |
| Worker без интерфейса | Файл `worker.mjs`, Node.js от 18 (предпочтительно актуальная LTS), командная строка OpenSSL 3, отдельный локальный OpenAI-совместимый сервер. npm install не требуется |
| Локальная генерация | Свой GGUF подходящего размера и CPU-сервер. Сервер входит в полные CPU-сборки приложения. Для отдельного Worker см. [llama.cpp b13586](https://github.com/ggml-org/llama.cpp/releases/tag/b13586). Для riscv64 предусмотрена сборка из исходников. Веса не включены |

## Basalt на NVIDIA

Для Windows и Linux x64 нужны драйвер NVIDIA с поддержкой CUDA 13, CUDA 13 с cuBLAS, `nvidia-smi` и SSD. Для установки на Linux нужны Bash, curl, tar и sha256sum. При отсутствии `uv` установщик загрузит его с проверкой контрольной суммы. Нужен доступ к сети для загрузки движка и зависимостей Python.

- SM 8.6 — [Basalt-Ampere 0.11.0-ampere.2 для Windows](https://github.com/dunkman/Basalt-Ampere/releases/download/v0.11.0-ampere.2/basalt-v0.11.0-ampere.2-windows-x64.zip) или [Linux](https://github.com/dunkman/Basalt-Ampere/releases/download/v0.11.0-ampere.2/basalt-v0.11.0-ampere.2-linux-x64.tar.gz).
- SM 8.9 — [Basalt-Ada для Windows](https://github.com/KurrynDev13/Basalt-Ada/releases/tag/v0.10.0-ada.1) или [Gleipnir CUDA 0.26 для Linux x64](https://github.com/cursedworld/Gleipnir/releases/download/v0.26.0/basalt-v0.10.0-gleipnir-sm89-026-linux-x64.tar.gz). Для Windows x64 оптимизированный файл входит в MSI. После обновления нажмите **Установить Ada 0.10** в папке текущего движка.
- SM 8.0 требует [собственной сборки Ampere](https://github.com/dunkman/Basalt-Ampere/releases/tag/v0.11.0-ampere.2).

Движок и веса загружаются отдельно. Для автоматической установки откройте **Модель → Установка Basalt и импорт**. Для готового пакета Qwen4 с DFlash2 укажите файл `.basalt` в профиле.

## Локальный CPU

Windows и Linux используют встроенный llama.cpp b13586. Для CPU нужен один цельный чат-GGUF. Архивы Basalt-Ada и видеокарта для CPU не требуются. Для Xeon E5 v3/v4 выбирайте x64.

- В Linux расширенные режимы NUMA используют `/usr/bin/numactl`. Пакеты устанавливают зависимость сами. В ручной установке Debian и Mint подойдёт `sudo apt install numactl`, в Arch — `sudo pacman -S numactl`. Процессу нужны разрешения ОС на привязку памяти. В контейнерах они могут отсутствовать. Для возврата к обычной схеме выберите «Авто».
- Для двух экземпляров нужны два разных сокета с отдельными NUMA-узлами, запас RAM на каждом для собственной копии GGUF с контекстом и два соседних свободных порта на 127.0.0.1. В режиме по умолчанию используется один сервер. Данные каналов Linux EDAC необязательны.
- Q8 KV требует совместимой реализации Flash Attention. При ошибке верните F16, Flash Attention «Авто» и отключите предугадывание. Для N-gram вторая модель не требуется.
- Автоподбор запускает выбранный GGUF только после явного подтверждения. Если запускать модель нельзя, используйте настройки профиля без замера.

## Изолированные рабочие копии

Для этой опции нужен [Git](https://git-scm.com/downloads) 2.31+ в PATH приложения и корень локального репозитория с первым коммитом. На Debian и Mint установите `sudo apt install git`, на Arch — `sudo pacman -S git`. Перезапустите Gleipnir после установки. Заложите до 64 МиБ текстовых файлов на редактора, место под индекс и служебные данные, а также 64 МиБ запаса на диске данных приложения. [Ограничения и очистка](docs/GUIDE.md#изолированные-правки-субагентов).

## Обновление до 0.26.0

Замените Worker и перезапустите его службу, сохранив конфигурацию и ключи. Проверьте, что выбранный ID есть в списке моделей локального API. Статус связи с Worker и состояние API проверяются отдельно. Для медленных CPU увеличьте тайм-аут в Cluster до 600 секунд при необходимости. Служба Worker не запускает отдельный сервер модели.

## Подготовка Worker

- Windows — установите [Node.js](https://nodejs.org/en/download) и [Git for Windows](https://git-scm.com/downloads/win). Если используете поставляемый с Git OpenSSL, для текущего PowerShell добавьте `$env:Path += ";$env:ProgramFiles\Git\usr\bin"`. Для автозапуска нужен постоянный PATH. Проверьте `openssl version`.
- Debian 12/13 и Mint 22 — `sudo apt update && sudo apt install nodejs openssl ca-certificates`. Для RISC-V используйте [Debian 13](https://packages.debian.org/trixie/nodejs).
- Arch — `sudo pacman -Syu --needed nodejs openssl ca-certificates`.
- Для связи между домами используйте доверенную VPN, например [WireGuard](https://www.wireguard.com/install/). Ограничьте входящий TCP 9842 адресом координатора. Не публикуйте API модели в интернете.

В каталоге с Worker проверьте зависимости командой `node worker.mjs doctor`. Она не запускает модели, не подключается к API и не создаёт ключи. Значение ready относится к зависимостям Worker. Далее подставьте адрес самого исполнителя и адрес уже настроенного API.

```sh
node worker.mjs init 192.168.1.20 9842 http://127.0.0.1:8092/v1
node worker.mjs serve
```

Во втором терминале выполните `node worker.mjs invite`. В течение пяти минут введите код и адрес `192.168.1.20:9842` в **Настройки → Cluster**. Разрешите проект, выберите модель и имя помощника, сохраните настройки.

## Проверенные платформы

Работа без весов проверена на x64. ARM64 и RISC-V 64 экспериментальные. Linux DEB предназначен только для указанной в имени архитектуры. PKGBUILD и ускоритель Basalt-Ada SM89 остаются для x86_64. Windows ARM64 использует CPU. Windows RISC-V и ARM32 не предусмотрены.

## Supercluster и SSH

- Координатор Windows или Linux использует системные [OpenSSH](https://www.openssh.com/) и ssh-keyscan. На Windows проверьте компонент «Клиент OpenSSH». В Debian и Mint нужен openssh-client, в Arch openssh. Для обратного туннеля нужен доступный SSH-сервер на координаторе.
- Для прямого управления Linux нужны sshd с ключом Ed25519, Bash, coreutils, пользовательский systemd и отдельная учётная запись с входом по ключу. Для Worker нужны Node.js 18+ и OpenSSL 3. Для полной диагностики полезны util-linux, iproute2 и numactl. Установка CPU также использует Python 3, curl, сертификаты и OpenMP. ARM64 и RISC-V требуют Git, CMake и компилятор C++.
- Для отдельного узла сборки нужен [Podman](https://podman.io/) без root, готовый образ и подготовленный проект. См. [инструкцию](https://github.com/cursedworld/Gleipnir/blob/main/docs/GUIDE.md#supercluster-и-ssh-в-0190). Для ручного Worker этот набор не требуется.

## Эксперимент RPC в 0.20.0

Для обычного автовыбора достаточно обновить Worker и настроить доступные ID моделей. Для совместного размещения GGUF в отдельной сессии нужны [Python 3](https://www.python.org/downloads/), [Git](https://git-scm.com/downloads), [CMake](https://cmake.org/download/) и компилятор C++ на всех участниках. Для Windows подойдут [Build Tools для Visual Studio](https://visualstudio.microsoft.com/downloads/) с инструментами C++ и Windows SDK. Для Debian и Mint нужны python3, git, cmake, build-essential, coreutils и openssh-server на исполнителях. Для Arch аналогично с python, base-devel и openssh.

Кнопки сборки устанавливают совместимые компоненты из [фиксированной ревизии llama.cpp](https://github.com/ggml-org/llama.cpp/tree/12e4ac331a5de4b905a9f07a0af6de7aa7d61666). Нужен доступ к GitHub. Порты RPC в локальную сеть не публикуйте. [Инструкция и ограничения](https://github.com/cursedworld/Gleipnir/blob/main/docs/GUIDE.md#одна-gguf-на-нескольких-cpu).
