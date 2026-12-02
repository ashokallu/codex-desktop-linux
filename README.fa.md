<h1 align="center">Rosterloom for Linux</h1>

<p align="center"><img src="assets/rosterloom.png" width="96" height="96" alt="Rosterloom"></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | فارسی</p>

Rosterloom توزیع مستقل جامعه برای برنامهٔ دسکتاپ رسمی ChatGPT در لینوکس است. این مخزن فقط کد منبع را منتشر می‌کند. فرایند ساخت بستهٔ پایدار امضاشدهٔ OpenAI را بررسی و محیط اجرایی آن را استخراج می‌کند. [پروفایل انتشار با ۲۷ قابلیت](linux-features/features.release.json)، شامل ACP، به‌صورت پیش‌فرض انتخاب می‌شود.

آزمایش‌های پیشین روی Ubuntu 24.04 amd64 انجام شده‌اند. ساخت، نصب و اجرای نسخهٔ نامزد فعلی هنوز نیاز به بررسی دارد. arm64 و توزیع‌های دیگر بررسی نشده‌اند. Gentoo و Nix/NixOS پشتیبانی نمی‌شوند.

## نصب

پس از دریافت مخزن، [پیش‌نیازهای ساخت](docs/build-and-packaging.md#prerequisites) را بخوانید. پروفایل پیش‌فرض به Rust 1.99.1 نیاز دارد. اگر این ابزار را ندارید، پیش از اجرای اسکریپت وابستگی‌ها Rustup را نصب کنید.

```bash
git clone https://github.com/ashokallu/codex-desktop-linux.git
cd codex-desktop-linux
bash scripts/install-deps.sh
```

در همان پوسته، طبق [مراحل آماده‌سازی پروفایل انتشار](docs/build-and-packaging.md#prepare-the-release-profile) نسخهٔ مشخص Rust را انتخاب کنید. CLI را از منبع مشخص‌شده بسازید، ابزار scope gate مربوط به ACP را آماده کنید، و متغیرهای هش و نسخهٔ منبع را نگه دارید. سپس `make build-app` را اجرا کنید.

طبق [مراحل ثبت ابزارهای کمکی و بسته‌بندی](docs/build-and-packaging.md#record-helper-inputs-and-package) منشأ همهٔ ابزارهای کمکی را ثبت کنید. در همان پوسته بستهٔ Debian را بسازید و نصب کنید.

```bash
make deb PACKAGE_WITH_UPDATER=1
make install
```

`make install` بستهٔ محلی Rosterloom و وابستگی‌هایش را با APT نصب می‌کند. برای به‌روزرسانی دستی، هنگام بسته‌بندی `PACKAGE_WITH_UPDATER=0` را انتخاب کنید. برنامه از منوی دسکتاپ با نام **Rosterloom** یا با فرمان `rosterloom` اجرا می‌شود.

در حالت پیش‌فرض، ChatGPT رسمی و Rosterloom از پروفایل مشترک Codex استفاده می‌کنند. پیش از اجرا، ChatGPT رسمی و دیگر نمونه‌های دسکتاپ را که از این پروفایل استفاده می‌کنند ببندید.

## پیکربندی و مستندات

- [ساخت و بسته‌بندی](docs/build-and-packaging.md)
- [نصب بومی و انتخاب قابلیت‌ها](docs/native-setup.md)
- [راهنمای نصب عامل‌های ACP](docs/agents/acp-host-checklist-ubuntu-24.md)
- [چگونگی کار Rosterloom](docs/how-rosterloom-works.md)
- [مجوز](LICENSE)
