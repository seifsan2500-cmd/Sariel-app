package com.lexhost.app

import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.CookieManager
import android.os.Build
import android.view.inputmethod.EditorInfo
import android.content.Intent
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {

    private val prefsName = "edwin_prefs"
    private val keyServerUrl = "server_url"

    private var webView: WebView? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
            filePathCallback?.onReceiveValue(uris.toTypedArray())
            filePathCallback = null
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        startEntryFlow()
    }

    private fun getSavedUrl(): String {
        val sp = getSharedPreferences(prefsName, Context.MODE_PRIVATE)
        return sp.getString(keyServerUrl, "")?.trim().orEmpty()
    }

    private fun saveUrl(url: String) {
        val sp = getSharedPreferences(prefsName, Context.MODE_PRIVATE)
        sp.edit().putString(keyServerUrl, url.trim()).apply()
    }

    private fun normalizeHostUrl(input: String): String {
        var url = input.trim()
        if (url.isEmpty()) return ""
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = "https://$url"
        }
        return url.trimEnd('/')
    }

    private fun applyPortToUrl(baseUrl: String, port: String): String {
        val cleanPort = port.trim().filter { it.isDigit() }
        if (cleanPort.isEmpty()) return baseUrl
        val normalized = normalizeHostUrl(baseUrl)
        val uri = Uri.parse(normalized)
        val host = uri.host ?: return normalized
        val scheme = uri.scheme ?: "http"
        val path = uri.encodedPath?.takeIf { it.isNotEmpty() && it != "/" } ?: ""
        return "$scheme://$host:$cleanPort$path"
    }

    private fun startEntryFlow() {
        val saved = getSavedUrl()
        if (saved.isNotEmpty()) {
            openWebView(saved)
        } else {
            showUrlSetupScreen("")
        }
    }

    private fun showUrlSetupScreen(prefill: String) {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setBackgroundColor(Color.parseColor("#0B0F19"))
        }

        val titleView = TextView(this).apply {
            text = "إعداد Edwin"
            textSize = 22f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }

        val hintView = TextView(this).apply {
            text = "أدخل رابط Edwin API الآمن (مثال: https://edwin.example.com)"
            textSize = 13f
            setTextColor(Color.parseColor("#94A3B8"))
            gravity = Gravity.CENTER
            setPadding(0, 16, 0, 28)
        }

        val urlInput = EditText(this).apply {
            setText(prefill)
            hint = "https://your-edwin-domain"
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(32, 28, 32, 28)
        }

        val portInput = EditText(this).apply {
            hint = "المنفذ (اختياري، مثل 9302)"
            inputType = InputType.TYPE_CLASS_NUMBER
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(32, 24, 32, 24)
        }

        val saveBtn = Button(this).apply {
            text = "حفظ وتشغيل"
            setOnClickListener {
                var normalized = normalizeHostUrl(urlInput.text.toString())
                if (normalized.isEmpty()) {
                    urlInput.error = "أدخل رابط السيرفر"
                    return@setOnClickListener
                }
                val portText = portInput.text.toString().trim()
                if (portText.isNotEmpty()) {
                    normalized = applyPortToUrl(normalized, portText)
                }
                saveUrl(normalized)
                openWebView(normalized)
            }
        }

        val clearBtn = Button(this).apply {
            text = "مسح الرابط المحفوظ"
            visibility = if (prefill.isNotEmpty()) View.VISIBLE else View.GONE
            setOnClickListener {
                saveUrl("")
                urlInput.setText("")
                portInput.setText("")
                visibility = View.GONE
            }
        }

        root.addView(titleView)
        root.addView(hintView)
        root.addView(urlInput)
        root.addView(
            portInput,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 16 }
        )
        root.addView(
            saveBtn,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 24 }
        )
        root.addView(
            clearBtn,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 12 }
        )

        setContentView(root)
    }

    private fun showPortDialog() {
        val currentUrl = getSavedUrl()
        val currentPort = Uri.parse(currentUrl).port.takeIf { it != -1 }?.toString().orEmpty()

        val input = EditText(this).apply {
            setText(currentPort)
            hint = "مثال: 9302"
            inputType = InputType.TYPE_CLASS_NUMBER
            setPadding(36, 28, 36, 28)
        }

        AlertDialog.Builder(this)
            .setTitle("تغيير المنفذ (Port)")
            .setView(input)
            .setPositiveButton("تطبيق") { _, _ ->
                val updated = applyPortToUrl(currentUrl, input.text.toString())
                saveUrl(updated)
                webView?.loadUrl(updated)
            }
            .setNegativeButton("إلغاء", null)
            .show()
    }

    private fun openWebView(url: String) {
        setContentView(R.layout.activity_main)

        findViewById<Button>(R.id.btnChangeUrl).setOnClickListener {
            showUrlSetupScreen(getSavedUrl())
        }

        findViewById<Button>(R.id.btnPort).setOnClickListener {
            showPortDialog()
        }

        val wv = findViewById<WebView>(R.id.webview)
        webView = wv

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) safeBrowsingEnabled = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false)

        val address = findViewById<EditText>(R.id.browserAddress)
        fun navigateBrowser() {
            var target = address.text.toString().trim()
            if (target.isEmpty()) return
            if (!target.contains("://")) {
                target = if (target.contains(" ") || !target.contains(".")) {
                    "https://www.google.com/search?q=" + Uri.encode(target)
                } else "https://$target"
            }
            val parsed = Uri.parse(target)
            if (parsed.scheme !in listOf("http", "https") || parsed.host.isNullOrBlank()) {
                address.error = "استخدم رابط HTTP أو HTTPS صالحاً"
                return
            }
            wv.loadUrl(parsed.toString())
        }
        findViewById<Button>(R.id.btnBrowserGo).setOnClickListener { navigateBrowser() }
        findViewById<Button>(R.id.btnBrowserReload).setOnClickListener { wv.reload() }
        findViewById<Button>(R.id.btnBrowserBack).setOnClickListener {
            if (wv.canGoBack()) wv.goBack() else wv.loadUrl(getSavedUrl())
        }
        address.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                navigateBrowser()
                true
            } else false
        }

        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return true
                return when (uri.scheme?.lowercase()) {
                    "http", "https" -> false
                    else -> true
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!url.isNullOrBlank() && (url.startsWith("https://") || url.startsWith("http://"))) {
                    address.setText(url)
                    CookieManager.getInstance().flush()
                }
            }
            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    val desc = error?.description?.toString() ?: "تعذر الاتصال بالسيرفر"
                    val html = """
                        <html><body style="background:#0b0f19;color:#fff;font-family:sans-serif;padding:24px;text-align:center;">
                        <h3>تعذر فتح الصفحة</h3>
                        <p style="color:#94a3b8;">$desc</p>
                        <p style="color:#64748b;font-size:13px;">تأكد من تشغيل Edwin API ورابط HTTPS أو استخدم زر تغيير الرابط بالأعلى.</p>
                        </body></html>
                    """.trimIndent()
                    view?.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null)
                }
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                fileChooserLauncher.launch("*/*")
                return true
            }
        }

        wv.loadUrl(url)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val wv = webView
        if (wv != null && wv.canGoBack()) {
            wv.goBack()
        } else {
            super.onBackPressed()
        }
    }
}
