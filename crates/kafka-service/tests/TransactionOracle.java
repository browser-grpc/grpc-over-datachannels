// Independent client for the local Kafka and Redpanda integration tests.
// Run from source with the kafka-clients jar shipped in KAFKA_HOME/libs.
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.TimeUnit;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

class TransactionOracle {
    public static void main(String[] args) {
        String broker = args[0], fromService = args[1], toService = args[2];
        Properties properties = new Properties();
        properties.put("bootstrap.servers", broker);
        properties.put("transactional.id", toService);
        properties.put("max.block.ms", "30000");
        List<String> all = new ArrayList<>(), committed = new ArrayList<>();
        try (var producer = new KafkaProducer<>(properties, new StringSerializer(), new StringSerializer())) {
            producer.initTransactions();
            for (String txn : Arrays.copyOfRange(args, 3, args.length)) {
                var values = Arrays.asList(txn.substring(1).split(","));
                all.addAll(values);
                producer.beginTransaction();
                var sends = values.stream()
                        .map(value -> producer.send(new ProducerRecord<>(toService, 0, null, value)))
                        .toList();
                // The broker must receive even the records we will abort.
                producer.flush();
                for (var sent : sends) {
                    try {
                        sent.get(30, TimeUnit.SECONDS);
                    } catch (Exception e) {
                        throw new AssertionError("Kafka producer failed", e);
                    }
                }
                if (txn.startsWith("+")) {
                    committed.addAll(values);
                    producer.commitTransaction();
                } else {
                    producer.abortTransaction();
                }
            }
        }
        verify(broker, fromService, "read_uncommitted", all);
        verify(broker, fromService, "read_committed", committed);
    }

    private static void verify(String broker, String topic, String isolation, List<String> expected) {
        Properties properties = new Properties();
        properties.put("bootstrap.servers", broker);
        properties.put("isolation.level", isolation);
        properties.put("enable.auto.commit", "false");
        properties.put("default.api.timeout.ms", "30000");
        var partition = new TopicPartition(topic, 0);
        try (var consumer = new KafkaConsumer<>(properties, new StringDeserializer(), new StringDeserializer())) {
            consumer.assign(List.of(partition));
            consumer.seek(partition, 0);
            var values = new ArrayList<String>();
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
            while (System.nanoTime() < deadline && values.size() < expected.size()) {
                consumer.poll(Duration.ofMillis(500)).forEach(record -> values.add(record.value()));
            }
            if (!values.equals(expected)) {
                throw new AssertionError(isolation + " expected " + expected + ", received " + values);
            }
            System.out.println("Kafka Java consumer " + isolation + " " + values);
        }
    }
}
