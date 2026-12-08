package org.apache.commons.lang3;
import org.junit.Test;
import static org.junit.Assert.assertEquals;
public class LongRangeTest {
  @Test public void boundaries() {
    assertEquals(0, LongRange.mutagateDiscount(9));
    assertEquals(20, LongRange.mutagateDiscount(10));
    assertEquals(20, LongRange.mutagateDiscount(11));
  }
}
