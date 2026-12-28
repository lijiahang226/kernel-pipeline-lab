import tilelang.ascend.language as T


@T.prim_func
def squared_distance(X: T.Tensor((128,), "float32"),
                     Y: T.Tensor((128,), "float32"),
                     D: T.Tensor((128,), "float32")):
    with T.Kernel(1):
        x = T.alloc_shared((128,), "float32")
        y = T.alloc_shared((128,), "float32")
        d = T.alloc_shared((128,), "float32")
        T.copy(X, x)
        T.copy(Y, y)
        with T.SimdVF():
            active = T.vmi.create_mask(64, size=64)
            for j in T.unroll(2, explicit=True):
                a = T.vmi.vload(x[j * 64], size=64)
                b = T.vmi.vload(y[j * 64], size=64)
                neg = T.vmi.vmuls(b, T.float32(-1), active)
                diff = T.vmi.vadd(a, neg, active)
                square = T.vmi.vmul(diff, diff, active)
                T.vmi.vstore(square, d[j * 64], active)
        T.copy(d, D)
