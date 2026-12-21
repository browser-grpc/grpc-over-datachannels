package grpcdc;

import java.util.ArrayDeque;
import java.util.concurrent.TimeUnit;

// The worker pumps its mailbox before taking an item. The native timed
// blocking path should never be reached on a single-threaded host.
final class WorkerQueue<E> extends ArrayDeque<E> {
    E take() throws InterruptedException { return remove(); }
    E poll(long timeout, TimeUnit unit) throws InterruptedException {
        throw new IllegalStateException("use Transport.Worker in the browser");
    }
}

final class WorkerTimeout extends Exception {}
