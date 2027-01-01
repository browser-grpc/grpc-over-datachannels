@file:OptIn(kotlin.js.ExperimentalJsExport::class)
package shapes

import kotlin.js.JsExport

@JsExport
fun runCorpus(first: String, second: String, inner: String, repeated: String) {
    checkCorpus(first, second, inner, repeated)
}
