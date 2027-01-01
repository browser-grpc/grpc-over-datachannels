import org.teavm.jso.JSBody;

/** TeaVM entry with the same message checks as the JVM driver. */
public class BrowserCorpus {
    @JSBody(script = "self.corpusDone = true;")
    private static native void done();

    public static void main(String[] args) throws Exception {
        grpcdc.BrowserControl.install();
        StructDriver.check(args);
        done();
    }
}
