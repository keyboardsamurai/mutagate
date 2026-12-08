package acme
class UserService {
  fun isEligible(age: Int): Boolean = age >= 18
  fun discountFor(count: Int): Int = if (count > 10) 20 else 0
}
