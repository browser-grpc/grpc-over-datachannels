package shapes

import scala.scalajs.js.annotation.JSExportTopLevel

object Browser {
  @JSExportTopLevel("runCorpus")
  def run(golden: String, second: String, inner: String, repeated: String): Unit =
    StructChecks.run(Array(golden, second, inner, repeated))
}
