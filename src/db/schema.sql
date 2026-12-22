CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  is_eval BOOLEAN NOT NULL DEFAULT false,
  is_demo BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  avg_prep_minutes INT NOT NULL DEFAULT 15 CHECK (avg_prep_minutes > 0),
  is_open BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id UUID PRIMARY KEY,
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_cents INT NOT NULL CHECK (price_cents > 0),
  category TEXT NOT NULL DEFAULT 'Mains',
  prep_minutes INT NOT NULL DEFAULT 12 CHECK (prep_minutes > 0),
  available BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant_id ON menu_items (restaurant_id);

CREATE TABLE IF NOT EXISTS riders (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity INT NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_load INT NOT NULL DEFAULT 0 CHECK (active_load >= 0),
  pending_offers INT NOT NULL DEFAULT 0 CHECK (pending_offers >= 0),
  vehicle_type TEXT NOT NULL DEFAULT 'bike',
  is_online BOOLEAN NOT NULL DEFAULT false,
  smoothed_speed_kmh DOUBLE PRECISION NOT NULL DEFAULT 20,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT riders_total_load_check CHECK (active_load + pending_offers <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  customer_id UUID NOT NULL REFERENCES users(id),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id),
  rider_id UUID NULL REFERENCES riders(id),
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_PENDING', 'REFUNDED')),
  total_cents INT NOT NULL CHECK (total_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  items_json JSONB NOT NULL,
  delivery_lat DOUBLE PRECISION NOT NULL,
  delivery_lng DOUBLE PRECISION NOT NULL,
  delivery_address TEXT NOT NULL DEFAULT '',
  prep_minutes INT NOT NULL DEFAULT 15 CHECK (prep_minutes > 0),
  dispatch_attempts INT NOT NULL DEFAULT 0,
  dispatch_round INT NOT NULL DEFAULT 1,
  dispatch_enqueued_at TIMESTAMPTZ,
  assigned_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_id ON orders (restaurant_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_rider_id ON orders (rider_id, status) WHERE rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned ON orders (ready_at ASC) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INT,
  response_body JSONB,
  order_id UUID NULL REFERENCES orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS order_events (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT,
  actor_id UUID,
  actor_role TEXT,
  event_type TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events (order_id, id ASC);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED')),
  round INT NOT NULL DEFAULT 1,
  distance_km DOUBLE PRECISION NOT NULL DEFAULT 0,
  is_batched BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_offers_one_pending_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_pending
  ON dispatch_offers (rider_id, expires_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_order_rider_recent
  ON dispatch_offers (order_id, rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_pending_expiry
  ON dispatch_offers (expires_at)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  amount_cents INT NOT NULL,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order_id ON payment_events (order_id);
