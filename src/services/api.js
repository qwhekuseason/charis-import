// CHARI - API Client Service

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Signing in: the server keeps the login in a secure cookie that this page's JavaScript can't
// read, so no script on the page (ours or a third party's) can copy it. The page only keeps a
// harmless "signed in" note, to know whether to ask the server who is signed in.
const LEGACY_TOKEN_KEY = 'charis_jwt_token'; // logins from before the cookie; moved over on next visit
const SIGNED_IN_KEY = 'charis_signed_in';

// Only an old login still kept by the page (sent once, so the server can move it into the cookie).
export const getAuthToken = () => {
  try { return localStorage.getItem(LEGACY_TOKEN_KEY); } catch { return null; }
};
const isMarkedSignedIn = () => {
  try { return localStorage.getItem(SIGNED_IN_KEY) === '1' || Boolean(getAuthToken()); } catch { return false; }
};

// Called after a successful sign-in / sign-up / password change: the cookie is already set.
export const setAuthToken = () => {
  try {
    localStorage.setItem(SIGNED_IN_KEY, '1');
    localStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch { /* private mode */ }
};

// Sign out on this device: forget the note and ask the server to clear the cookie.
export const removeAuthToken = () => {
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.removeItem(SIGNED_IN_KEY);
  } catch { /* private mode */ }
  fetch(`${API_BASE}/auth/logout`, { method: 'POST', credentials: 'same-origin' }).catch(() => {});
};

// A sleeping or crashed server can answer with an HTML error page — read that as "no data"
// so callers show their own friendly message instead of "Unexpected token '<'".
const readJson = async (res) => {
  try {
    return await res.json();
  } catch {
    return {};
  }
};

const getAuthHeaders = () => {
  const token = getAuthToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
};

// ---------------------------------------------------------------------------
// Authentication API
// ---------------------------------------------------------------------------

/**
 * Register a new user account
 */
export async function registerUser(userData) {
  const res = await fetch(`${API_BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(userData),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(data.error || 'Failed to register account');
  }
  setAuthToken();
  return data;
}

/**
 * Login user
 */
export async function loginUser(email, password) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(data.error || 'Invalid email or password');
  }
  setAuthToken();
  return data;
}

/**
 * Get current logged in user profile with orders
 */
export async function getCurrentUser() {
  if (!isMarkedSignedIn()) return null;

  try {
    const res = await fetch(`${API_BASE}/auth/me`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) {
      if (res.status === 401) removeAuthToken();
      return null;
    }
    const data = await readJson(res);
    if (data.user) setAuthToken();
    return data.user;
  } catch (error) {
    console.warn('Failed to fetch authenticated user:', error);
    return null;
  }
}

/**
 * Update user profile
 */
export async function updateUserProfile(profileData) {
  const res = await fetch(`${API_BASE}/auth/profile`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify(profileData),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(data.error || 'Failed to update profile');
  }
  return data.user;
}

// ---------------------------------------------------------------------------
// Products & Categories API
// ---------------------------------------------------------------------------

/**
 * Fetch all products from PostgreSQL database
 */
export async function getProducts(queryParams = {}) {
  try {
    const params = new URLSearchParams();
    if (queryParams.category && queryParams.category !== 'all') {
      params.append('category', queryParams.category);
    }
    if (queryParams.search) params.append('search', queryParams.search);
    if (queryParams.sort) params.append('sort', queryParams.sort);
    if (queryParams.featured) params.append('featured', 'true');

    const res = await fetch(`${API_BASE}/products?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
    const data = await readJson(res);
    return data.data || [];
  } catch (error) {
    console.warn('API error fetching products, using fallback:', error);
    return null;
  }
}

/**
 * Fetch single product by ID or Slug
 */
export async function getProduct(idOrSlug) {
  try {
    const res = await fetch(`${API_BASE}/products/${idOrSlug}`);
    if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
    const data = await readJson(res);
    return data.data;
  } catch (error) {
    console.warn('API error fetching product:', error);
    return null;
  }
}

/**
 * Fetch categories with product counts
 */
export async function getCategories() {
  try {
    const res = await fetch(`${API_BASE}/categories`);
    if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
    const data = await readJson(res);
    return data.data || [];
  } catch (error) {
    console.warn('API error fetching categories:', error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Orders API
// ---------------------------------------------------------------------------

/**
 * Place a new checkout order into PostgreSQL
 */
// `idempotencyKey` makes "Place order" safe to send twice: the server creates one order per key
// and answers repeats with that same order.
export async function createOrder(orderPayload, { idempotencyKey } = {}) {
  try {
    const send = () => fetch(`${API_BASE}/orders`, {
      method: 'POST',
      headers: { ...getAuthHeaders(), ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }) },
      body: JSON.stringify(orderPayload),
    });
    let res = await send();
    // The first attempt is still being processed (e.g. a double tap): wait and ask again once.
    if (res.status === 409 && idempotencyKey && res.headers.get('Retry-After')) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      res = await send();
    }
    if (!res.ok) {
      const err = await readJson(res);
      throw new Error(err.error || 'Failed to place order');
    }
    return await readJson(res);
  } catch (error) {
    console.error('API error creating order:', error);
    throw error;
  }
}

/**
 * Track an order by tracking code + the phone number used at checkout.
 * Signed-in customers can omit the phone for their own orders.
 */
export async function trackOrder(orderCode, phone = '') {
  try {
    const query = phone ? `?phone=${encodeURIComponent(phone.trim())}` : '';
    const res = await fetch(`${API_BASE}/orders/${encodeURIComponent(orderCode.trim())}${query}`, {
      headers: getAuthHeaders(),
    });
    const data = await readJson(res);
    if (!res.ok) {
      throw new Error(data.error || 'Order not found');
    }
    return data.data;
  } catch (error) {
    console.error('API error tracking order:', error);
    throw error;
  }
}

/**
 * Change the signed-in user's password
 */
export async function changePassword(currentPassword, newPassword) {
  const res = await fetch(`${API_BASE}/auth/password`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Could not change the password.');
  // Other devices are signed out; this one got a fresh login cookie.
  setAuthToken();
  return data;
}

/**
 * Email a password-reset link. Resolves the same way whether or not the account exists.
 */
export async function requestPasswordReset(email) {
  let res;
  try {
    res = await fetch(`${API_BASE}/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const data = await readJson(res);
  if (!res.ok) throw Object.assign(new Error(data.error || 'Could not send the reset email.'), { emailUnavailable: Boolean(data.emailUnavailable) });
  return data;
}

/**
 * Set a new password using the code from the reset email. Signs the user in on success.
 */
export async function resetPassword(token, password) {
  let res;
  try {
    res = await fetch(`${API_BASE}/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password }),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const data = await readJson(res);
  if (!res.ok) throw Object.assign(new Error(data.error || 'Could not reset the password.'), { expired: Boolean(data.expired) });
  setAuthToken();
  return data;
}

/**
 * Submit contact inquiry to PostgreSQL
 */
export async function submitInquiry(inquiryData) {
  try {
    const res = await fetch(`${API_BASE}/inquiries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(inquiryData),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.error || 'Failed to submit inquiry');
    return data;
  } catch (error) {
    console.error('API error submitting inquiry:', error);
    throw error;
  }
}

/**
 * Upload a customer's screenshot for "Request an item". Returns the stored photo link.
 */
export async function uploadRequestPhoto(file) {
  const form = new FormData();
  form.append('image', file);
  let res;
  try {
    res = await fetch(`${API_BASE}/inquiries/photo`, { method: 'POST', body: form });
  } catch {
    throw new Error('Could not upload the photo. Check your connection and try again.');
  }
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Could not upload the photo.');
  return data.url;
}

/**
 * Backend health check
 */
export async function checkServerHealth() {
  try {
    const res = await fetch(`${API_BASE}/health`);
    if (!res.ok) return { online: false };
    const data = await readJson(res);
    return { online: true, ...data };
  } catch {
    return { online: false };
  }
}

// ---------------------------------------------------------------------------
// Store Owner / Admin Dashboard API
// ---------------------------------------------------------------------------

/**
 * Fetch all orders for admin
 */
export async function getAllOrders() {
  const res = await fetch(`${API_BASE}/orders`, {
    headers: getAuthHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch orders');
  const data = await readJson(res);
  return data.data || [];
}

/**
 * Update order status (e.g. PROCESSING -> SHIPPED -> DELIVERED)
 */
export async function updateOrderStatus(orderId, orderStatus, paymentStatus) {
  const res = await fetch(`${API_BASE}/orders/${orderId}/status`, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify({ orderStatus, paymentStatus }),
  });
  if (!res.ok) throw new Error((await readJson(res)).error || 'Failed to update order status');
  const data = await readJson(res);
  return data.data;
}

/**
 * Create a new product in the database
 */
export async function createProduct(productData) {
  const res = await fetch(`${API_BASE}/products`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(productData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to create product');
  return data.data;
}

/**
 * Update existing product details
 */
export async function updateProduct(productId, productData) {
  const res = await fetch(`${API_BASE}/products/${productId}`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify(productData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update product');
  return data.data;
}

/**
 * Delete a product from catalog
 */
export async function deleteProduct(productId) {
  const res = await fetch(`${API_BASE}/products/${productId}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  if (!res.ok) throw new Error('Failed to delete product');
  return await readJson(res);
}

/**
 * Fetch all contact form inquiries
 */
export async function getAllInquiries() {
  const res = await fetch(`${API_BASE}/inquiries`, {
    headers: getAuthHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch inquiries');
  const data = await readJson(res);
  return data.data || [];
}

/**
 * Fetch all registered users (Admin only)
 */
export async function getAllUsers() {
  const res = await fetch(`${API_BASE}/auth/users`, {
    headers: getAuthHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch users');
  const data = await readJson(res);
  return data.data || [];
}

/**
 * Upload an image file to server (Admin)
 */
export async function uploadImage(file) {
  const formData = new FormData();
  formData.append('image', file);

  const token = getAuthToken();
  const headers = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}/upload`, {
    method: 'POST',
    headers,
    body: formData,
  });

  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(data.error || 'Failed to upload image file');
  }

  return data.url;
}

/**
 * Fetch all discounts (Admin)
 */
export async function getAllDiscounts() {
  const res = await fetch(`${API_BASE}/discounts`, {
    headers: getAuthHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch discounts');
  const data = await readJson(res);
  return data.data || [];
}

/**
 * Create a new discount (Admin)
 */
export async function createDiscount(discountData) {
  const res = await fetch(`${API_BASE}/discounts`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(discountData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to create discount');
  return data.data;
}

/**
 * Update or toggle discount status (Admin)
 */
export async function updateDiscount(id, discountData) {
  const res = await fetch(`${API_BASE}/discounts/${id}`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify(discountData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update discount');
  return data.data;
}

/**
 * Delete a discount (Admin)
 */
export async function deleteDiscount(id) {
  const res = await fetch(`${API_BASE}/discounts/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to delete discount');
  return data;
}

/**
 * Validate promo code against current subtotal (Customer / Checkout)
 */
export async function validateDiscountCode(code, subtotal) {
  const res = await fetch(`${API_BASE}/discounts/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, subtotal }),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Invalid promo code');
  return data;
}

// ---------------------------------------------------------------------------
// Logistics & Container Batches API
// ---------------------------------------------------------------------------

/**
 * Fetch all container & air cargo batches
 */
export async function getAllBatches() {
  try {
    const res = await fetch(`${API_BASE}/batches`, {
      headers: getAuthHeaders(),
    });
    const data = await readJson(res);
    return data.data || [];
  } catch (error) {
    console.error('API error fetching batches:', error);
    return [];
  }
}

/**
 * Fetch active sea and air batches
 */
export async function getActiveBatches() {
  try {
    const res = await fetch(`${API_BASE}/batches/active`);
    const data = await readJson(res);
    return data.data || null;
  } catch (error) {
    console.warn('API error fetching active batches:', error);
    return null;
  }
}

/**
 * Create a new container or air cargo batch (Admin)
 */
export async function createBatch(batchData) {
  const res = await fetch(`${API_BASE}/batches`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(batchData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to create batch');
  return data.data;
}

/**
 * Update an existing container batch or advance stage (Admin)
 */
export async function updateBatch(batchId, batchData) {
  const res = await fetch(`${API_BASE}/batches/${batchId}`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify(batchData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update batch');
  return data.data;
}

/**
 * Delete a batch (Admin)
 */
export async function deleteBatch(batchId) {
  const res = await fetch(`${API_BASE}/batches/${batchId}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to delete batch');
  return data;
}

// ---------------------------------------------------------------------------
// Treasure hunt — promo codes are never listed publicly; they are revealed when found.
// ---------------------------------------------------------------------------

export async function claimHiddenCode(huntId) {
  const res = await fetch(`${API_BASE}/hunt/${encodeURIComponent(huntId)}/claim`, { method: 'POST' });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'This code is no longer available');
  return data.data;
}

// ---------------------------------------------------------------------------
// Product Reviews API
// ---------------------------------------------------------------------------

/**
 * Fetch reviews for a specific product or all products
 */
export async function getReviews(productId) {
  try {
    const url = productId ? `${API_BASE}/reviews?productId=${encodeURIComponent(productId)}` : `${API_BASE}/reviews`;
    const res = await fetch(url);
    const data = await readJson(res);
    return data.data || [];
  } catch (error) {
    console.warn('Could not fetch reviews:', error);
    return [];
  }
}

/**
 * Signed-in customer's referral code, store credit balance and credit history
 */
export async function getMyReferrals() {
  const res = await fetch(`${API_BASE}/referrals/me`, { headers: getAuthHeaders() });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Could not load referral details');
  return data.data;
}

/**
 * Submit a customer review (persisted to Neon PostgreSQL)
 */
export async function submitReview(reviewData) {
  const res = await fetch(`${API_BASE}/reviews`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(reviewData),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error || 'Failed to submit review');
  return data.data;
}



