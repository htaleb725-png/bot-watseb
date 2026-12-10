---
title: ONA WhatsApp Bot
emoji: 🏛️
colorFrom: green
colorTo: gray
sdk: docker
app_port: 7860
suggested_hardware: cpu-basic
pinned: false
---

# بوت واتساب مكتب النائب علا الناشي — الناصرية

نظام الاستعلامات والرد الآلي الذكي عبر واتساب لمكتب النائب علا الناشي في الناصرية، مجهّز للتشغيل المباشر على **Hugging Face Spaces** عبر Docker على المنفذ `7860` بعتاد **CPU basic (مجاني)** مع المزامنة التلقائية من مستودع GitHub (`htaleb725-png/bot-watsb`).

## إعدادات Hugging Face Space المطلوبة
1. **Space Hardware**: اختر **CPU basic · 2 vCPU · 16 GB · FREE** (تأكد من عدم اختيار ZeroGPU لأنه مخصص لـ Gradio فقط).
2. **Variables and secrets** (أضفها من Settings دون كتابتها في الكود):
   - `GEMINI_API_KEY`: مفتاح Gemini API (إلزامي).
   - `ADMIN_PASSWORD`: كلمة مرور لوحة التحكم الإدارية.
   - `GMAIL_USER` و `GMAIL_APP_PASSWORD`: اختياري لإرسال رموز استعادة كلمة المرور.
   - `SUPABASE_URL` و `SUPABASE_KEY`: اختياري عند الحاجة للربط المباشر بـ Supabase.

## مسارات فحص الاستقرار (24/7 Keep-Alive)
- `GET /health`
- `GET /api/health`
