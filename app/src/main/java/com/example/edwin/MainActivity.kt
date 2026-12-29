package com.example.edwin

import android.Manifest
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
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

    private val requestPermissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            startEntryFlow()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val permissions = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissions += Manifest.permission.READ_MEDIA_IMAGES
            permissions += Manifest.permission.READ_MEDIA_VIDEO
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                permissions += Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            }
        } else {
            permissions += Manifest.permission.READ_EXTERNAL_STORAGE
        }

        requestPermissions.launch(permissions.toTypedArray())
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
            text = "إعداد سيرفر Edwin"
            textSize = 22f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }

        val hintView = TextView(this).apply {
            text = "ضع رابط السيرفر بعد ضبط المتغيرات وتشغيله في الاستضافة (مثال: https://your-bot.example.com)"
            textSize = 13f
            setTextColor(Color.parseColor("#94A3B8"))
            gravity = Gravity.CENTER
            setPadding(0, 16, 0, 28)
        }

        val urlInput = EditText(this).apply {
            setText(prefill)
            hint = "https://..."
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(32, 28, 32, 28)
        }

        val saveBtn = Button(this).apply {
            text = "حفظ وتشغيل"
            setOnClickListener {
                val normalized = normalizeHostUrl(urlInput.text.toString())
                if (normalized.isEmpty()) {
                    urlInput.error = "أدخل رابط السيرفر"
                    return@setOnClickListener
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
                visibility = View.GONE
            }
        }

        root.addView(titleView)
        root.addView(hintView)
        root.addView(urlInput)
        root.addView(
            saveBtn,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 28 }
        )
        root.addView(
            clearBtn,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 14 }
        )

        setContentView(root)
    }

    private fun openWebView(url: String) {
        setContentView(R.layout.activity_main)
        val wv = findViewById<WebView>(R.id.webview)
        webView = wv

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        }

        wv.webViewClient = WebViewClient()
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
