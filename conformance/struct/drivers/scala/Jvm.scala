package shapes

object StructDriver {
  def main(args: Array[String]): Unit = {
    if (System.getenv("GRPC_DC_CORPUS_LINKED") == "1") grpcdc.RustControl.install()
    def read(path: String): String = {
      val file = scala.io.Source.fromFile(path)
      try file.mkString finally file.close()
    }
    StructChecks.run(args.take(2) ++ args.drop(2).map(read))
  }
}
