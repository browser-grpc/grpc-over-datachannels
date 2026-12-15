package v1

import "testing"

// Keep the budget deterministic across machines. The sample includes three
// nested messages and enough length-delimited fields to expose boxing.
func TestEventDecodeAllocationBudget(t *testing.T) {
	wire := benchEvent().MarshalDC()
	allocs := testing.AllocsPerRun(100, func() {
		var event Event
		if err := event.UnmarshalDC(wire); err != nil {
			t.Fatal(err)
		}
		if len(event.Tags) != 3 || event.Seq != 123456789 || len(event.Payload) != 1024 {
			t.Fatal("incomplete event")
		}
	})
	if allocs > 10 {
		t.Fatalf("Event decoder used %.0f allocations, budget is 10", allocs)
	}
}
