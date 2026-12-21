package com.rexy47.manhwa_ocr_studio

import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import com.googlecode.tesseract.android.TessBaseAPI
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Tesseract OCR bridge (Tesseract4Android).
 *
 * Channel "app.ocrstudio/tesseract":
 *   init(dataPath, lang)      -> Bool   (dataPath holds tessdata/<lang>.traineddata)
 *   words(path, psm)          -> List<Map>  word boxes: text/conf/x/y/w/h
 *   text(path, psm)           -> String
 *   dispose()                 -> Bool
 *
 * Recognition runs on a single background thread; results are posted
 * back on the platform thread as required by MethodChannel.
 */
class MainActivity : FlutterActivity() {

    private var tess: TessBaseAPI? = null
    private var initedLang: String? = null
    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "app.ocrstudio/tesseract")
            .setMethodCallHandler { call, result ->
                executor.execute {
                    try {
                        when (call.method) {
                            "init" -> {
                                val dataPath = call.argument<String>("dataPath")
                                    ?: throw IllegalArgumentException("dataPath missing")
                                val lang = call.argument<String>("lang")
                                    ?: throw IllegalArgumentException("lang missing")
                                val ok = doInit(dataPath, lang)
                                main.post { result.success(ok) }
                            }
                            "words" -> {
                                val path = call.argument<String>("path")
                                    ?: throw IllegalArgumentException("path missing")
                                val psm = call.argument<Int>("psm") ?: 3
                                val words = doWords(path, psm)
                                main.post { result.success(words) }
                            }
                            "text" -> {
                                val path = call.argument<String>("path")
                                    ?: throw IllegalArgumentException("path missing")
                                val psm = call.argument<Int>("psm") ?: 3
                                val text = doText(path, psm)
                                main.post { result.success(text) }
                            }
                            "dispose" -> {
                                doDispose()
                                main.post { result.success(true) }
                            }
                            else -> main.post { result.notImplemented() }
                        }
                    } catch (e: Exception) {
                        main.post { result.error("OCR_ERROR", e.message ?: e.toString(), null) }
                    }
                }
            }
    }

    private fun doInit(dataPath: String, lang: String): Boolean {
        if (tess != null && initedLang == lang) return true
        doDispose()
        val api = TessBaseAPI()
        if (!api.init(dataPath, lang, TessBaseAPI.OEM_LSTM_ONLY)) {
            api.recycle()
            return false
        }
        api.setPageSegMode(TessBaseAPI.PageSegMode.PSM_AUTO)
        api.setVariable("user_defined_dpi", "300")
        tess = api
        initedLang = lang
        return true
    }

    private fun doWords(path: String, psm: Int): List<Map<String, Any>> {
        val api = tess ?: throw IllegalStateException("OCR engine not initialized")
        val out = ArrayList<Map<String, Any>>()
        api.setPageSegMode(psm)
        api.setImage(File(path))
        api.getUTF8Text() // triggers recognition
        val it = api.resultIterator ?: return out
        try {
            it.begin()
            // walk forward to the first word
            while (!it.isAtBeginningOf(TessBaseAPI.PageIteratorLevel.RIL_WORD)) {
                if (!it.next(TessBaseAPI.PageIteratorLevel.RIL_WORD)) return out
            }
            while (true) {
                val text = it.getUTF8Text(TessBaseAPI.PageIteratorLevel.RIL_WORD)?.trim() ?: ""
                val conf = it.confidence(TessBaseAPI.PageIteratorLevel.RIL_WORD).toDouble()
                val r: Rect = it.getBoundingRect(TessBaseAPI.PageIteratorLevel.RIL_WORD)
                if (text.isNotEmpty()) {
                    out.add(
                        mapOf(
                            "text" to text,
                            "conf" to conf,
                            "x" to r.left.toDouble(),
                            "y" to r.top.toDouble(),
                            "w" to r.width().toDouble(),
                            "h" to r.height().toDouble(),
                        )
                    )
                }
                if (!it.next(TessBaseAPI.PageIteratorLevel.RIL_WORD)) break
            }
        } finally {
            it.delete()
        }
        return out
    }

    private fun doText(path: String, psm: Int): String {
        val api = tess ?: throw IllegalStateException("OCR engine not initialized")
        api.setPageSegMode(psm)
        api.setImage(File(path))
        return api.getUTF8Text() ?: ""
    }

    private fun doDispose() {
        tess?.recycle()
        tess = null
        initedLang = null
    }

    override fun onDestroy() {
        doDispose()
        super.onDestroy()
    }
}
