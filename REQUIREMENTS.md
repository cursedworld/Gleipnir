# Gleipnir — что установить

Выберите роль машины. AMD64, x64 и x86_64 обозначают одну архитектуру для процессоров Intel и AMD. ARM64 также называется AArch64. Здесь RISC-V означает riscv64. Проверить систему можно через `uname -m` в Linux или `[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture` в PowerShell.

| Роль | Обязательные компоненты |
| --- | --- |
| Настольное приложение Windows | [WebView2 Evergreen Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) и Microsoft Visual C++ Runtime для [x64](https://aka.ms/vs/17/release/vc_redist.x64.exe) или [ARM64](https://aka.ms/vs/17/release/vc_redist.arm64.exe). Для Cluster и TypeScript LSP нужен [Node.js LTS](https://nodejs.org/en/download) в PATH |
| Настольное приложение Linux | Графический сеанс. Системные зависимости устанавливаются через `sudo apt install ./имя.deb` или `sudo pacman -U ./имя.pkg.tar.zst` |
| Worker без интерфейса | Файл `worker.mjs`, Node.js от 18 (предпочтительно актуальная LTS), командная строка OpenSSL 3, отдельный локальный OpenAI-совместимый сервер. npm install не требуется |
| Локальная генерация | Свой GGUF подходящего размера и CPU-сервер. Сервер входит в полные CPU-сборки приложения. Для отдельного Worker см. [llama.cpp b13586](https://github.com/ggml-org/llama.cpp/releases/tag/b13586). Для riscv64 предусмотрена сборка из исходников. Веса не включены |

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
