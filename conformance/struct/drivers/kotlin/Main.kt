package shapes

fun main(args: Array<String>) {
    if (System.getenv("GRPC_DC_CORPUS_LINKED") == "1") grpcdc.RustControl.install()
    checkCorpus(args[0], args[1], java.io.File(args[2]).readText(), java.io.File(args[3]).readText())
}
